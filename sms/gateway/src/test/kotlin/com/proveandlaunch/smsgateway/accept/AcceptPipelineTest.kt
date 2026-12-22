// Tests for the rules every message passes before we accept it. Acceptance is the moment we charge (decided
// 2026-12-11: charge on acceptance, no automatic refunds), so everything that can refuse a message runs first.
package com.proveandlaunch.smsgateway.accept

import com.proveandlaunch.smsgateway.FakeClock
import com.proveandlaunch.smsgateway.MessageClass
import com.proveandlaunch.smsgateway.SmppStatus
import com.proveandlaunch.smsgateway.TestAccounts
import com.proveandlaunch.smsgateway.billing.InMemoryLedger
import com.proveandlaunch.smsgateway.billing.InMemoryPriceBook
import com.proveandlaunch.smsgateway.policy.ContentFilter
import com.proveandlaunch.smsgateway.policy.ContentRule
import com.proveandlaunch.smsgateway.policy.InMemoryDnd
import com.proveandlaunch.smsgateway.policy.RuleLevel
import com.proveandlaunch.smsgateway.queue.LaneQueue
import com.proveandlaunch.smsgateway.text.Network
import com.proveandlaunch.smsgateway.text.SmsText
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AcceptPipelineTest {
    private val clock = FakeClock(Instant.parse("2026-12-12T10:00:00Z")) // 11:00 in Lagos
    private val ledger = InMemoryLedger().apply { credit("tenant-1", "NGN", 10_000) }
    private val prices = InMemoryPriceBook().apply {
        set("NG", Network.MTN, MessageClass.MARKETING, "NGN", 400)
        set("NG", Network.MTN, MessageClass.TRANSACTIONAL, "NGN", 650)
        set("NG", null, MessageClass.MARKETING, "NGN", 450)
    }
    private val dnd = InMemoryDnd(setOf(2348039999999))
    private val queue = LaneQueue()
    private val pipeline = AcceptPipeline(
        prices = prices, ledger = ledger, dnd = dnd, queue = queue, clock = clock,
        filter = ContentFilter(listOf(ContentRule("loan approved", RuleLevel.BLOCK), ContentRule("promo", RuleLevel.HOLD, classes = setOf(MessageClass.TRANSACTIONAL)))),
    )
    private val account = TestAccounts.acme()

    private fun submit(text: String = "Hello from Acme", to: String = "08031234567", from: String = "ACME", serviceType: String = "") =
        pipeline.accept(account, SubmitRequest(source = from, destination = to, serviceType = serviceType, message = SmsText.fromString(text), wantsReceipt = true))

    @Test fun `a good message is accepted, charged per part and queued`() {
        val r = assertIs<AcceptResult.Accepted>(submit())
        assertEquals(400, r.charged.amountMinor)
        assertEquals("NGN", r.charged.currency)
        assertEquals(10_000 - 400, ledger.balance("tenant-1", "NGN"))
        assertEquals(16, r.messageId.length)
        assertEquals(1, queue.size())
        val two = assertIs<AcceptResult.Accepted>(submit(text = "a".repeat(200)))
        assertEquals(800, two.charged.amountMinor)
    }

    @Test fun `a spam word is accepted and charged, saved as stopped and due at once, never held (migration 0093)`() {
        val saved = mutableListOf<Draft>()
        val q = LaneQueue()
        val p = AcceptPipeline(prices, MessageStore { _, d -> saved += d; SaveResult.Saved(7, d.expectedCharge) }, dnd,
            ContentFilter(listOf(ContentRule("free bet", RuleLevel.SPAM), ContentRule("promo", RuleLevel.HOLD))), q, clock)
        // A marketing text outside promo hours would normally wait; a stopped one is due now because it never goes out.
        clock.set(Instant.parse("2026-12-12T22:00:00Z"))
        val r = assertIs<AcceptResult.Accepted>(p.accept(account, SubmitRequest("ACME", "08031234567", "", SmsText.fromString("promo: free b.e.t inside"), true)))
        assertEquals(400, r.charged.amountMinor)
        assertTrue(saved.single().stopped)
        assertEquals(false, saved.single().held) // spam wins over a hold: nothing is left to review
        val m = q.poll(clock.instant())!!
        assertTrue(m.stopped)
        assertEquals(r.messageId, m.messageId)
        // A reviewed campaign text still can't send a spam word.
        assertIs<AcceptResult.Accepted>(p.accept(account, SubmitRequest("ACME", "08031234567", "", SmsText.fromString("free bet"), true, reviewed = true)))
        assertTrue(saved.last().stopped)
    }

    @Test fun `client-split messages longer than the part limit are refused (S-016)`() {
        val part = SmsText.read(byteArrayOf(0x05, 0x00, 0x03, 0x07, 11, 1) + "hello".toByteArray(), 0, true)
        val r = pipeline.accept(account, SubmitRequest("ACME", "08031234567", "", part, true))
        assertEquals(SmppStatus.ESME_RINVMSGLEN, (r as AcceptResult.Rejected).status)
    }

    @Test fun `a blocked phrase split across client parts is still caught (S-016)`() {
        fun part(seq: Int, text: String) = SmsText.read(byteArrayOf(0x05, 0x00, 0x03, 0x09, 2, seq.toByte()) + text.toByteArray(), 0, true)
        assertIs<AcceptResult.Accepted>(pipeline.accept(account, SubmitRequest("ACME", "08031234567", "", part(1, "Your loan "), true)))
        val r = pipeline.accept(account, SubmitRequest("ACME", "08031234567", "", part(2, "approved"), true))
        assertEquals(SmppStatus.VENDOR_BLOCKED_CONTENT, (r as AcceptResult.Rejected).status)
    }

    @Test fun `a blocked country is refused before anything is charged (migration 0108)`() {
        val anywhere = TestAccounts.acme(countries = setOf("NG", "US"))
        val r = assertIs<AcceptResult.Rejected>(pipeline.accept(anywhere, SubmitRequest(source = "ACME", destination = "+12025550123", serviceType = "",
            message = SmsText.fromString("Hi"), wantsReceipt = false)))
        assertEquals("we don't send to this country", r.reason)
        assertEquals(10_000, ledger.balance("tenant-1", "NGN"))
        assertEquals(0, queue.size())
    }

    @Test fun `message ids are unpredictable and unique`() {
        val ids = (1..20).map { (submit() as AcceptResult.Accepted).messageId }.toSet()
        assertEquals(20, ids.size)
    }

    @Test fun `a badly formed sender ID is refused, not charged`() {
        assertEquals(SmppStatus.ESME_RINVSRCADR, (submit(from = "TwelveLetter") as AcceptResult.Rejected).status)
        assertEquals(SmppStatus.ESME_RINVSRCADR, (submit(from = "12") as AcceptResult.Rejected).status)
        assertEquals(SmppStatus.ESME_RINVSRCADR, (submit(from = "Acme!") as AcceptResult.Rejected).status)
        assertEquals(10_000, ledger.balance("tenant-1", "NGN"))
    }

    @Test fun `any well-formed sender ID is accepted, not only registered ones (0124)`() {
        assertTrue(submit(from = "NewBrand") is AcceptResult.Accepted)
        assertTrue(submit(from = "08031234567") is AcceptResult.Accepted)
    }

    @Test fun `bad numbers and countries the login may not send to are refused`() {
        assertEquals(SmppStatus.ESME_RINVDSTADR, (submit(to = "12345") as AcceptResult.Rejected).status)
        assertEquals(SmppStatus.ESME_RINVDSTADR, (submit(to = "+233241234567") as AcceptResult.Rejected).status)
    }

    @Test fun `a country with no price is refused rather than sent free`() {
        val acct = TestAccounts.acme(countries = setOf("NG", "GH"))
        val r = pipeline.accept(acct, SubmitRequest("ACME", "+233241234567", "", SmsText.fromString("hi"), true))
        assertEquals(SmppStatus.ESME_RINVDSTADR, (r as AcceptResult.Rejected).status)
    }

    @Test fun `blocked words are refused before charging`() {
        assertEquals(SmppStatus.VENDOR_BLOCKED_CONTENT, (submit(text = "Your loan approved") as AcceptResult.Rejected).status)
        assertEquals(10_000, ledger.balance("tenant-1", "NGN"))
    }

    @Test fun `marketing to a DND number is refused and never charged, transactional still goes`() {
        assertEquals(SmppStatus.VENDOR_DND, (submit(to = "08039999999") as AcceptResult.Rejected).status)
        assertEquals(10_000, ledger.balance("tenant-1", "NGN"))
        assertIs<AcceptResult.Accepted>(submit(to = "08039999999", serviceType = "TXN"))
    }

    @Test fun `promotional words on the transactional route are held for review`() {
        val r = assertIs<AcceptResult.Accepted>(submit(text = "Big promo today", serviceType = "TXN"))
        assertTrue(r.held)
        assertNull(queue.poll(clock.instant()), "held messages are not released by themselves")
    }

    @Test fun `a class the login may not use is refused`() {
        assertEquals(SmppStatus.ESME_RINVSERTYP, (submit(serviceType = "OTP") as AcceptResult.Rejected).status)
        assertEquals(SmppStatus.ESME_RINVSERTYP, (submit(serviceType = "WHATEVER") as AcceptResult.Rejected).status)
    }

    @Test fun `not enough credit is refused`() {
        val poor = InMemoryLedger().apply { credit("tenant-1", "NGN", 300) }
        val p = AcceptPipeline(prices, poor, dnd, ContentFilter(emptyList()), LaneQueue(), clock)
        assertEquals(SmppStatus.VENDOR_NO_CREDIT, (p.accept(account, SubmitRequest("ACME", "08031234567", "", SmsText.fromString("hi"), true)) as AcceptResult.Rejected).status)
        assertEquals(300, poor.balance("tenant-1", "NGN"))
    }

    @Test fun `a full queue says so and does not charge`() {
        val small = TestAccounts.acme(maxQueued = 1)
        assertIs<AcceptResult.Accepted>(pipeline.accept(small, SubmitRequest("ACME", "08031234567", "", SmsText.fromString("hi"), true)))
        val r = pipeline.accept(small, SubmitRequest("ACME", "08031234567", "", SmsText.fromString("hi"), true))
        assertEquals(SmppStatus.ESME_RMSGQFUL, (r as AcceptResult.Rejected).status)
        assertEquals(10_000 - 400, ledger.balance("tenant-1", "NGN"))
    }

    @Test fun `marketing outside 8am to 8pm Lagos time waits until 8am`() {
        clock.set(Instant.parse("2026-12-12T21:30:00Z")) // 22:30 in Lagos
        val r = assertIs<AcceptResult.Accepted>(submit())
        assertEquals(Instant.parse("2026-12-13T07:00:00Z"), r.releaseAt)
        assertNull(queue.poll(clock.instant()))
        val txn = assertIs<AcceptResult.Accepted>(submit(serviceType = "TXN"))
        assertEquals(clock.instant(), txn.releaseAt, "transactional messages go at once")
    }

    @Test fun `the queue releases one-time codes first, then transactional, then marketing`() {
        val acct = TestAccounts.acme(classes = MessageClass.entries.toSet())
        prices.set("NG", Network.MTN, MessageClass.OTP, "NGN", 700)
        pipeline.accept(acct, SubmitRequest("ACME", "08031234567", "MKT", SmsText.fromString("m"), true))
        pipeline.accept(acct, SubmitRequest("ACME", "08031234567", "TXN", SmsText.fromString("t"), true))
        pipeline.accept(acct, SubmitRequest("ACME", "08031234567", "OTP", SmsText.fromString("o"), true))
        val order = generateSequence { queue.poll(clock.instant()) }.map { it.messageClass }.toList()
        assertEquals(listOf(MessageClass.OTP, MessageClass.TRANSACTIONAL, MessageClass.MARKETING), order)
    }

    @Test fun `a number the database skipped is never queued, and its customer is told once (migration 0094)`() {
        val told = mutableListOf<Pair<String, String>>()
        // The database answers: saved and charged as usual (or free), but skipped because the number never receives texts.
        val store = MessageStore { _, d -> SaveResult.Saved(42L, d.expectedCharge, skipped = "unreachable") }
        val p = AcceptPipeline(prices, store, dnd, ContentFilter(emptyList()), queue, clock, onSkipped = { m, why -> told += m.messageId to why })
        val r = assertIs<AcceptResult.Accepted>(p.accept(account, SubmitRequest("ACME", "08031234567", "", SmsText.fromString("Hi"), true)))
        assertEquals("unreachable", r.skipped)
        assertEquals(0, queue.size())
        assertEquals(listOf(r.messageId to "unreachable"), told)
        // Its queue room was given back: the login can still fill its whole queue.
        assertTrue(queue.tryReserve(account.id, 1))
    }

    @Test fun `a message the database did not skip goes in the queue as before`() {
        val store = MessageStore { _, d -> SaveResult.Saved(43L, d.expectedCharge) }
        var told = 0
        val p = AcceptPipeline(prices, store, dnd, ContentFilter(emptyList()), queue, clock, onSkipped = { _, _ -> told++ })
        val r = assertIs<AcceptResult.Accepted>(p.accept(account, SubmitRequest("ACME", "08031234567", "", SmsText.fromString("Hi"), true)))
        assertNull(r.skipped)
        assertEquals(1, queue.size())
        assertEquals(0, told)
    }
}
