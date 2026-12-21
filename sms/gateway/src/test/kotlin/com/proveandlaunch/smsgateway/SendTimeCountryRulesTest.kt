// Messages already in the queue are checked against today's country rules just before they go (finding S-356): a
// country the super admin blocked after acceptance is never handed to a partner, and a marketing text that comes
// back outside its country's hours (a restart, a release, a partner that was down) waits for the next opening.
package com.proveandlaunch.smsgateway

import com.proveandlaunch.smsgateway.billing.InMemoryLedger
import com.proveandlaunch.smsgateway.billing.InMemoryPriceBook
import com.proveandlaunch.smsgateway.billing.Money
import com.proveandlaunch.smsgateway.ops.MemoryAuditSink
import com.proveandlaunch.smsgateway.policy.BlockedCountries
import com.proveandlaunch.smsgateway.policy.ContentFilter
import com.proveandlaunch.smsgateway.policy.InMemoryDnd
import com.proveandlaunch.smsgateway.policy.PromoHours
import com.proveandlaunch.smsgateway.queue.QueuedMessage
import com.proveandlaunch.smsgateway.text.Network
import com.proveandlaunch.smsgateway.text.SmsText
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class SendTimeCountryRulesTest {
    private fun message(dbId: Long, country: String, cls: MessageClass, now: Instant) = QueuedMessage("%016x".format(dbId), "acc-1",
        "tenant-1", cls, "ACME", 2348031234567, country, Network.MTN, SmsText.fromString("Hello"), Money(400, "NGN"), now, now, false,
        dbId = dbId, expiresAt = now.plusSeconds(3600))

    private fun run(clock: Clock, blocked: BlockedCountries, messages: List<QueuedMessage>, waitFor: Long):
        Pair<List<Long>, Map<Long, Pair<String, String?>>> {
        val sent = CopyOnWriteArrayList<Long>()
        val recorded = ConcurrentHashMap<Long, Pair<String, String?>>()
        val durable = object : Durable {
            override fun claim(dbId: Long) = true
            override fun scan(before: Instant?, known: (Long) -> Boolean, add: (QueuedMessage) -> Boolean): Int {
                messages.forEach { add(it) }; return messages.size
            }
        }
        val gw = Gateway.start(
            GatewayConfig(host = "127.0.0.1", port = 0), accounts = InMemoryAccountStore(listOf(TestAccounts.acme())), prices = InMemoryPriceBook(),
            ledger = InMemoryLedger(), dnd = InMemoryDnd(emptySet()), filter = ContentFilter(emptyList()),
            sender = MessageSender { m -> sent += m.dbId!!; SendOutcome(ReportState.DELIVRD) }, audit = MemoryAuditSink(), clock = clock,
            status = StatusSink { id, s, e -> recorded[id] = s to e }, durable = durable, promoHours = PromoHours(), blocked = blocked,
        )
        gw.use {
            val until = System.currentTimeMillis() + 5_000
            while (System.currentTimeMillis() < until && waitFor !in sent) Thread.sleep(20)
            Thread.sleep(300) // give the other message the same chance to (wrongly) go
        }
        return sent.toList() to recorded.toMap()
    }

    @Test fun `a message to a country blocked after acceptance is rejected and never sent`() {
        val now = Instant.now()
        val (sent, recorded) = run(Clock.systemUTC(), BlockedCountries(setOf("GH")),
            listOf(message(1, "GH", MessageClass.TRANSACTIONAL, now), message(2, "NG", MessageClass.TRANSACTIONAL, now)), waitFor = 2)
        assertEquals("rejected" to Gateway.COUNTRY_BLOCKED, recorded[1])
        assertTrue(1L !in sent, "the blocked-country message reached a partner")
        assertTrue(2L in sent, "the other message should still go")
    }

    @Test fun `a marketing text back in the queue at night waits and a transactional one still goes`() {
        // 02:00 in Lagos: outside Nigeria's 08:00-20:00 marketing hours.
        val clock = Clock.fixed(Instant.parse("2026-12-22T01:00:00Z"), ZoneOffset.UTC)
        val now = clock.instant()
        val (sent, recorded) = run(clock, BlockedCountries(emptySet()),
            listOf(message(1, "NG", MessageClass.MARKETING, now), message(2, "NG", MessageClass.TRANSACTIONAL, now)), waitFor = 2)
        assertTrue(1L !in sent, "a marketing text went out at night")
        assertNull(recorded[1], "the marketing text should wait, not finish")
        assertTrue(2L in sent, "transactional texts have no hours")
    }
}
