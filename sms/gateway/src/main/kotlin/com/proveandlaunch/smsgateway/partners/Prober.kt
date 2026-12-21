// Test texts to our own handsets through each partner, to catch fake delivery reports (IND-024 G9, migration 0119;
// sms/design/routing-and-failover.md, "Test handsets").
package com.proveandlaunch.smsgateway.partners

import com.proveandlaunch.smsgateway.MessageClass
import com.proveandlaunch.smsgateway.PartnerReceipt
import com.proveandlaunch.smsgateway.ReportState
import com.proveandlaunch.smsgateway.billing.Money
import com.proveandlaunch.smsgateway.db.UCR
import com.proveandlaunch.smsgateway.ops.AuditSink
import com.proveandlaunch.smsgateway.queue.QueuedMessage
import com.proveandlaunch.smsgateway.text.SmsText
import java.time.Clock

/** A test text the database says is due: which partner carries it, to which of our handsets, with which code. */
data class DueProbe(val probeId: Long, val partnerId: String, val msisdn: Long, val country: String, val sender: String, val token: String)

/** The database side (messaging.gw_probes_due / gw_probe_sent / gw_probe_report); a fake in tests. */
interface ProbeStore {
    /** Takes due test texts; each is taken once, ever, so a crash loses one rather than sending two. */
    fun due(limit: Int): List<DueProbe>
    /** Records the partner's reference, or null when the partner never took it (the probe ends "not sent"). */
    fun sent(probeId: Long, partnerRef: String?)
    /** Records the partner's report for a test text. */
    fun report(partnerId: String, partnerRef: String, state: String)
}

/**
 * Every [intervalMs], sends the due test texts, each through exactly the partner it is testing (never failing over:
 * another partner's answer would test the wrong one). The partner's later report is claimed by [claimReport] before
 * the gateway looks for a business message, so a test text never touches a business's records or charges. References
 * are kept in memory for [keepRefs] texts. Two reports would otherwise slip past (S-383), and a faking partner sends
 * exactly those: one that arrives before the submit's answer (kept by [notice] while we wait on that partner and
 * matched once the reference is known), and one for a reference no longer in memory, after a restart (passed to the
 * database by [unmatchedReport] when no business message claimed it either). Logs ids only.
 */
class Prober(
    private val store: ProbeStore,
    private val linkFor: (String) -> PartnerConnection?,
    private val audit: AuditSink,
    private val clock: Clock = Clock.systemUTC(),
    private val intervalMs: Long = 60_000,
    private val batch: Int = 20,
    private val keepRefs: Int = 5_000,
) : AutoCloseable {
    @Volatile private var running = true
    private var thread: Thread? = null
    /** The partner a test text is being handed to right now (one at a time), and its reports seen meanwhile. */
    @Volatile private var submitting: String? = null
    private val early = ArrayDeque<PartnerReceipt>()
    private val refs = object : LinkedHashMap<String, Long>(256, 0.75f, false) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Long>?) = size > keepRefs
    }

    /** One pass: returns how many test texts a partner took. */
    fun runOnce(): Int {
        var sent = 0
        for (p in store.due(batch)) {
            val link = linkFor(p.partnerId)
            synchronized(early) { early.clear() }
            submitting = p.partnerId
            val ref = try {
                if (link == null || !link.isUp()) null else when (val a = link.submit(message(p))) {
                    // A test text is one part; anything less than all of it isn't a fair test.
                    is Attempt.Sent -> a.ref.takeIf { a.partsSent == a.partsTotal }
                    else -> null
                }
            } catch (e: Exception) { null } finally { submitting = null }
            // The reference is recorded first, so a report recorded next always finds its test text.
            store.sent(p.probeId, ref)
            if (ref != null) {
                val before = synchronized(early) { early.firstOrNull { it.partnerRef == ref }.also { early.clear() } }
                if (before != null) record(before) else synchronized(refs) { refs[key(p.partnerId, ref)] = p.probeId }
            }
            audit.record(if (ref != null) "probe.sent" else "probe.not_sent", mapOf("probe" to p.probeId, "partner" to p.partnerId))
            if (ref != null) sent++
        }
        return sent
    }

    /**
     * True when [r] is the report for one of our test texts; it is then recorded and goes no further. Otherwise, while a
     * test text is being handed to that partner, the report is kept briefly in case it is that text's (S-383); it still
     * goes on to the gateway, since it may be a business's.
     */
    fun claimReport(r: PartnerReceipt): Boolean {
        if (synchronized(refs) { refs.remove(key(r.partnerId, r.partnerRef)) } == null) {
            if (submitting == r.partnerId) synchronized(early) { if (early.size < EARLY_MAX) early.addLast(r) }
            return false
        }
        record(r)
        return true
    }

    /** A report no business message matched (after a restart, say): it may be a test text's, so the database checks. */
    fun unmatchedReport(r: PartnerReceipt) { record(r) }

    private fun record(r: PartnerReceipt) {
        try { store.report(r.partnerId, r.partnerRef, word(r.state)) } catch (e: Exception) {
            audit.record("probe.report_failed", mapOf("partner" to r.partnerId, "error" to e.javaClass.simpleName))
        }
    }

    private fun message(p: DueProbe): QueuedMessage {
        val now = clock.instant()
        // Ours, so no business and no charge; transactional, the class a partner is least likely to filter.
        return QueuedMessage("probe-${p.probeId}", "", "", MessageClass.TRANSACTIONAL, p.sender, p.msisdn, p.country, null,
            SmsText.fromString(wording(p)), Money(0, UCR), now, now, wantsReceipt = false)
    }

    /**
     * The test text: an everyday message with the code in it, varied so a partner can't pick ours out by a fixed
     * wording (S-382). The handset matches any 8-character word of the code's letters, so none of these words may be
     * 8 letters long from that alphabet.
     */
    internal fun wording(p: DueProbe): String = WORDINGS[Math.floorMod(p.probeId * 31 + p.token.hashCode(), WORDINGS.size)].replace("{c}", p.token)

    /** Starts the loop on its own platform thread (jSMPP blocks). Any failure keeps it going, logged once. */
    fun start(): Prober {
        thread = Thread.ofPlatform().daemon(true).name("smsgw-prober").start {
            var failing = false
            while (running) {
                try { Thread.sleep(intervalMs) } catch (_: InterruptedException) { return@start }
                try {
                    runOnce()
                    if (failing) { failing = false; audit.record("probe.recovered", emptyMap()) }
                } catch (e: Exception) {
                    if (!failing) { failing = true; audit.record("probe.failed", mapOf("error" to e.javaClass.simpleName)) }
                }
            }
        }
        return this
    }

    override fun close() { running = false; thread?.interrupt() }

    internal companion object {
        /** Reports kept while one submit is answered: a partner answers one submit in well under this many reports. */
        const val EARLY_MAX = 200
        val WORDINGS = listOf(
            "Your reference is {c}. Thank you.",
            "Order {c} is on its way.",
            "Booking {c} is confirmed for you.",
            "Use {c} to finish signing in.",
            "Receipt {c}: payment received, thanks.",
            "Ticket {c} is ready to collect.",
        )
        fun key(partner: String, ref: String) = "$partner|$ref"
        fun word(s: ReportState) = when (s) { ReportState.DELIVRD -> "delivered"; ReportState.UNKNOWN -> "unknown"; else -> "failed" }
    }
}
