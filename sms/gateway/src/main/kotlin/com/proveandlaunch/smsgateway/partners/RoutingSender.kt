// Sends each message through the best partner for it and fails over to the next (sms/design/routing-and-failover.md).
package com.proveandlaunch.smsgateway.partners

import com.proveandlaunch.smsgateway.MessageSender
import com.proveandlaunch.smsgateway.ReportState
import com.proveandlaunch.smsgateway.SendOutcome
import com.proveandlaunch.smsgateway.db.classKey
import com.proveandlaunch.smsgateway.db.networkKey
import com.proveandlaunch.smsgateway.ops.AuditSink
import com.proveandlaunch.smsgateway.queue.QueuedMessage

/**
 * For each message: the route's partners in order, skipping any whose binds are all down. A partner that is busy or
 * failing (throttled, queue full, system error) passes the message to the next; one that refuses the message for
 * good (bad number, barred) ends it as failed with the partner's code. Two rounds, a second apart, then it fails.
 * A partner that took the submit but never answered ends it as unknown: it may have gone, so it is never tried
 * elsewhere (that could send it twice). Every failover is logged with the partner ids, never the number or text.
 */
class RoutingSender(private val pool: PartnerPool, private val audit: AuditSink, private val roundPauseMs: Long = 1_000,
                    /** Numbers that moved network (IND-024 G10): routed, and costed, by the network they are on now. */
                    private val ported: com.proveandlaunch.smsgateway.policy.PortedNumbers = com.proveandlaunch.smsgateway.policy.PortedNumbers()) : MessageSender {

    /** Whether any partner for this message is up. If not, the gateway waits rather than claiming and failing it. */
    override fun ready(msg: QueuedMessage): Boolean = candidates(msg).any { pool.link(it.id)?.isUp() == true }

    override fun send(msg: QueuedMessage): SendOutcome = send(msg, emptySet())

    /**
     * As [send], skipping the partners in [avoid]: the one re-send of a transactional or OTP message goes through a
     * partner other than the one that went quiet on it (Resender).
     */
    fun send(msg: QueuedMessage, avoid: Set<String>): SendOutcome {
        val list = candidates(msg).filter { it.id !in avoid }
        if (list.isEmpty()) {
            audit.record("route.none", mapOf("message" to msg.messageId, "country" to msg.countryIso))
            return SendOutcome(ReportState.UNDELIV, NO_ROUTE)
        }
        repeat(2) { round ->
            for (p in list) {
                val link = pool.link(p.id) ?: continue
                if (!link.isUp()) continue
                when (val a = link.submit(msg)) {
                    is Attempt.Sent -> {
                        // Our cost is for the parts the partner actually took (finding S-046).
                        val cost = pool.table().cost(p.id, msg.countryIso, routeNetwork(msg), classKey(msg.messageClass))
                            ?.let { Math.multiplyExact(it, a.partsSent.toLong()) }
                        if (a.partsSent < a.partsTotal) {
                            // Part of the text went: the message failed, and the partner and cost are still recorded.
                            // No automatic refund (owner's decision, 11 Dec 2026); the super admin may refund by hand.
                            audit.record("route.partial", mapOf("message" to msg.messageId, "partner" to p.id, "sent" to a.partsSent, "of" to a.partsTotal))
                            return SendOutcome(ReportState.UNDELIV, PARTIAL, p.id, null, cost, p.currency, partnerRefSent = a.ref)
                        }
                        return SendOutcome.submitted(p.id, a.ref, cost, p.currency)
                    }
                    is Attempt.Permanent ->
                        return if (a.code < 0) SendOutcome(ReportState.UNKNOWN, 0)
                        else SendOutcome(ReportState.UNDELIV, a.code)
                    is Attempt.Temporary ->
                        audit.record("route.failover", mapOf("message" to msg.messageId, "partner" to p.id, "status" to a.code, "round" to round + 1))
                }
            }
            if (round == 0) try { Thread.sleep(roundPauseMs) } catch (_: InterruptedException) { return SendOutcome(ReportState.UNKNOWN, 0) }
        }
        return SendOutcome(ReportState.UNDELIV, ALL_BUSY)
    }

    private fun candidates(msg: QueuedMessage) =
        pool.table().candidates(msg.tenantId, msg.countryIso, routeNetwork(msg), classKey(msg.messageClass))

    /**
     * The network a message is routed on: where the number is now if it moved, else its prefix's network. The real
     * network is used only when it has partners for the message and the dearest of them costs no more than the dearest
     * on the prefix's route, in the same currency (S-388): the business was charged the prefix route's price, so a move
     * must never make a text cost us more than that charge was built on. Otherwise it keeps going by prefix.
     */
    private fun routeNetwork(msg: QueuedMessage): String {
        val prefix = networkKey(msg.network)
        val real = ported.networkOf(msg.destination) ?: return prefix
        val t = pool.table(); val cls = classKey(msg.messageClass)
        val there = t.candidates(msg.tenantId, msg.countryIso, real, cls)
        if (there.isEmpty()) return prefix
        val here = t.candidates(msg.tenantId, msg.countryIso, prefix, cls)
        fun dearest(ps: List<Partner>, n: String) = ps.map { (it.currency) to t.cost(it.id, msg.countryIso, n, cls) }
        val a = dearest(there, real); val b = dearest(here, prefix)
        val currencies = (a + b).map { it.first }.toSet()
        if (currencies.size != 1 || (a + b).any { it.second == null }) return prefix
        return if (a.maxOf { it.second!! } <= (b.maxOfOrNull { it.second!! } ?: Long.MIN_VALUE)) real else prefix
    }

    companion object {
        /** Our own error codes in reports (the partner's codes are below 0x400). */
        const val NO_ROUTE = 0x410
        const val ALL_BUSY = 0x411
        /** Only some parts reached the partner. */
        const val PARTIAL = 0x412
    }
}
