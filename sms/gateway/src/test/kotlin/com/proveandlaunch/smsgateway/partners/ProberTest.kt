// Test texts go through exactly the partner being tested, and their reports never reach a business (IND-024 G9).
package com.proveandlaunch.smsgateway.partners

import com.proveandlaunch.smsgateway.PartnerReceipt
import com.proveandlaunch.smsgateway.ReportState
import com.proveandlaunch.smsgateway.ops.MemoryAuditSink
import com.proveandlaunch.smsgateway.queue.QueuedMessage
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class ProberTest {
    private class FakeStore(val due: List<DueProbe>) : ProbeStore {
        val sent = mutableListOf<Pair<Long, String?>>()
        val reports = mutableListOf<Triple<String, String, String>>()
        override fun due(limit: Int) = due.take(limit)
        override fun sent(probeId: Long, partnerRef: String?) { sent += probeId to partnerRef }
        override fun report(partnerId: String, partnerRef: String, state: String) { reports += Triple(partnerId, partnerRef, state) }
    }

    private class FakeLink(val up: Boolean, val answer: (QueuedMessage) -> Attempt) : PartnerConnection {
        val got = mutableListOf<QueuedMessage>()
        override val partner: Partner get() = error("not used")
        override fun isUp() = up
        override fun bindsUp() = if (up) 1 else 0
        override fun submit(msg: QueuedMessage): Attempt { got += msg; return answer(msg) }
        override fun close() {}
    }

    private fun probe(id: Long, partner: String) = DueProbe(id, partner, 255700000119, "TZ", "PLTest", "ABCD2345")

    @Test fun `each test text goes through its own partner only, and a refusal or a down partner marks it not sent`() {
        val a = FakeLink(true) { Attempt.Sent("ref-a") }
        val b = FakeLink(true) { Attempt.Temporary(0x58, "busy") }
        val c = FakeLink(false) { Attempt.Sent("never") }
        val half = FakeLink(true) { Attempt.Sent("ref-h", partsSent = 1, partsTotal = 2) }
        val store = FakeStore(listOf(probe(1, "a"), probe(2, "b"), probe(3, "c"), probe(4, "gone"), probe(5, "h")))
        val links = mapOf("a" to a, "b" to b, "c" to c, "h" to half)
        val audit = MemoryAuditSink()
        val sent = Prober(store, { links[it] }, audit).runOnce()
        assertEquals(1, sent)
        assertEquals(listOf(1L to "ref-a", 2L to null, 3L to null, 4L to null, 5L to null), store.sent)
        assertEquals(1, a.got.size); assertEquals(1, b.got.size); assertEquals(0, c.got.size)
        val msg = a.got.single()
        assertTrue(msg.message.text.contains("ABCD2345")); assertEquals(1, msg.message.parts)
        assertEquals(255700000119, msg.destination); assertEquals("PLTest", msg.source); assertEquals("", msg.tenantId)
        assertFalse(audit.events().any { it.contains("255700000119") || it.contains("ABCD2345") })
    }

    @Test fun `the report for a test text is claimed once and recorded, and other reports pass through`() {
        val store = FakeStore(listOf(probe(7, "a")))
        val prober = Prober(store, { FakeLink(true) { Attempt.Sent("r7") } }, MemoryAuditSink())
        prober.runOnce()
        assertFalse(prober.claimReport(PartnerReceipt("a", "other", ReportState.DELIVRD, 0)))
        assertFalse(prober.claimReport(PartnerReceipt("b", "r7", ReportState.DELIVRD, 0)))
        assertTrue(prober.claimReport(PartnerReceipt("a", "r7", ReportState.DELIVRD, 0)))
        assertFalse(prober.claimReport(PartnerReceipt("a", "r7", ReportState.UNDELIV, 0)))
        assertEquals(listOf(Triple("a", "r7", "delivered")), store.reports)
    }

    @Test fun `only so many references are kept in memory`() {
        val store = FakeStore((1L..3L).map { probe(it, "a") })
        var n = 0
        val prober = Prober(store, { FakeLink(true) { Attempt.Sent("r${++n}") } }, MemoryAuditSink(), keepRefs = 2)
        prober.runOnce()
        assertFalse(prober.claimReport(PartnerReceipt("a", "r1", ReportState.DELIVRD, 0)))
        assertTrue(prober.claimReport(PartnerReceipt("a", "r3", ReportState.UNDELIV, 0)))
        assertEquals("failed", store.reports.single().third)
    }

    @Test fun `a report that arrives before the submit's answer is still matched to its test text`() {
        val store = FakeStore(listOf(probe(9, "a")))
        lateinit var prober: Prober
        val link = FakeLink(true) {
            // A faking partner answers "delivered" at once, before the submit's answer reaches us.
            assertFalse(prober.claimReport(PartnerReceipt("a", "r9", ReportState.DELIVRD, 0)))
            assertFalse(prober.claimReport(PartnerReceipt("b", "r9", ReportState.UNDELIV, 0)))
            Attempt.Sent("r9")
        }
        prober = Prober(store, { link }, MemoryAuditSink())
        prober.runOnce()
        assertEquals(listOf(Triple("a", "r9", "delivered")), store.reports)
        assertFalse(prober.claimReport(PartnerReceipt("a", "r9", ReportState.DELIVRD, 0)))
    }

    @Test fun `a report nothing else matched goes to the database to check`() {
        val store = FakeStore(emptyList())
        Prober(store, { null }, MemoryAuditSink()).unmatchedReport(PartnerReceipt("a", "old", ReportState.DELIVRD, 0))
        assertEquals(listOf(Triple("a", "old", "delivered")), store.reports)
    }

    @Test fun `test texts vary their wording and only the code looks like a code`() {
        val prober = Prober(FakeStore(emptyList()), { null }, MemoryAuditSink())
        val texts = (1L..60L).map { prober.wording(DueProbe(it, "a", 1, "TZ", "PLTest", "QWERTY23")) }
        assertTrue(texts.toSet().size > 3)
        val code = Regex("\\b[A-HJ-NP-Z2-9]{8}\\b")
        texts.forEach { t -> assertEquals(listOf("QWERTY23"), code.findAll(t.uppercase()).map { it.value }.toList(), t) }
    }
}
