// Sends delivery reports (DLRs) back to customers over SMPP, and keeps them until a receiver is connected.
package com.proveandlaunch.smsgateway.smpp

import com.proveandlaunch.smsgateway.ReportState
import com.proveandlaunch.smsgateway.ops.AuditSink
import org.jsmpp.bean.DataCoding
import org.jsmpp.bean.DeliveryReceipt
import org.jsmpp.bean.ESMClass
import org.jsmpp.bean.GSMSpecificFeature
import org.jsmpp.bean.GeneralDataCoding
import org.jsmpp.bean.MessageMode
import org.jsmpp.bean.MessageType
import org.jsmpp.bean.NumberingPlanIndicator
import org.jsmpp.bean.OptionalParameter
import org.jsmpp.bean.RegisteredDelivery
import org.jsmpp.bean.TypeOfNumber
import org.jsmpp.session.SMPPServerSession
import org.jsmpp.util.DeliveryReceiptState
import java.time.Clock
import java.time.Instant
import java.util.Date
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ConcurrentLinkedDeque
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.ExecutorService
import java.util.concurrent.atomic.AtomicInteger

/**
 * Tracks which accepted messages want a report, finds a receiver (RX or TRX) connection of the same login, and
 * sends the receipt as deliver_sm. Reports wait in a bounded per-login backlog while no receiver is bound, and go
 * out when one binds, because a customer's systems reconcile billing from them.
 */
class ReportDispatcher(private val audit: AuditSink, private val clock: Clock, private val executor: ExecutorService, private val maxPending: Int) {
    private data class Tracked(val accountId: String, val source: String, val destination: Long, val acceptedAt: Instant, val parts: Int)
    private data class Report(val messageId: String, val t: Tracked, val state: ReportState, val error: Int, val doneAt: Instant)

    private val tracked = ConcurrentHashMap<String, Tracked>()
    private val receivers = ConcurrentHashMap<String, CopyOnWriteArrayList<SMPPServerSession>>()
    private val pending = ConcurrentHashMap<String, ConcurrentLinkedDeque<Report>>()
    private val turn = AtomicInteger()

    /** Remember an accepted message that asked for a report (registered_delivery). */
    fun track(messageId: String, accountId: String, source: String, destination: Long, acceptedAt: Instant, parts: Int) {
        tracked[messageId] = Tracked(accountId, source, destination, acceptedAt, parts)
    }

    /** A connection that can receive reports has bound. Sends anything that was waiting. */
    fun addReceiver(accountId: String, session: SMPPServerSession) {
        receivers.computeIfAbsent(accountId) { CopyOnWriteArrayList() }.add(session)
        executor.execute { flush(accountId) }
    }

    fun removeReceiver(accountId: String, session: SMPPServerSession) {
        receivers[accountId]?.remove(session)
    }

    /** The final outcome of a message. Ignored for messages nobody asked a report for. */
    fun report(messageId: String, state: ReportState, error: Int) {
        val t = tracked.remove(messageId) ?: return
        val r = Report(messageId, t, state, error, clock.instant())
        if (!deliver(r)) enqueue(r)
    }

    /** Reports waiting for a receiver of this login. */
    fun pending(accountId: String): Int = pending[accountId]?.size ?: 0

    private fun flush(accountId: String) {
        val q = pending[accountId] ?: return
        while (true) {
            val r = q.pollFirst() ?: return
            if (!deliver(r)) { q.addFirst(r); return }
        }
    }

    private fun enqueue(r: Report) {
        val q = pending.computeIfAbsent(r.t.accountId) { ConcurrentLinkedDeque() }
        q.addLast(r)
        // Bounded so a customer who never binds a receiver can't fill our memory. Dropped reports are logged
        // (count only); the message status stays queryable in the app's reports.
        if (q.size > maxPending) {
            q.pollFirst()
            audit.record("report.dropped", mapOf("account" to r.t.accountId, "reason" to "backlog_full"))
        }
    }

    private fun deliver(r: Report): Boolean {
        val list = receivers[r.t.accountId] ?: return false
        if (list.isEmpty()) return false
        // Spread reports across the login's receivers, trying each once.
        repeat(list.size) {
            val s = list.getOrNull(Math.floorMod(turn.getAndIncrement(), list.size)) ?: return false
            if (!s.sessionState.isBound) return@repeat
            try {
                send(s, r)
                return true
            } catch (e: Exception) {
                audit.record("report.send_failed", mapOf("account" to r.t.accountId, "error" to e.javaClass.simpleName))
            }
        }
        return false
    }

    private fun send(s: SMPPServerSession, r: Report) {
        val delivered = if (r.state == ReportState.DELIVRD) r.t.parts else 0
        // The receipt text field is left empty: repeating the message text in a report would copy personal data.
        val receipt = DeliveryReceipt(r.messageId, r.t.parts, delivered, Date.from(r.t.acceptedAt), Date.from(r.doneAt), jsmppState(r.state), "%03d".format(r.error % 1000), "")
        s.deliverShortMessage(
            "", TypeOfNumber.INTERNATIONAL, NumberingPlanIndicator.ISDN, r.t.destination.toString(),
            TypeOfNumber.ALPHANUMERIC, NumberingPlanIndicator.UNKNOWN, r.t.source,
            ESMClass(MessageMode.DEFAULT, MessageType.SMSC_DEL_RECEIPT, GSMSpecificFeature.DEFAULT), 0, 0,
            RegisteredDelivery(0), GeneralDataCoding() as DataCoding, receipt.toString().toByteArray(Charsets.US_ASCII),
            // SMPP 3.4 TLVs so clients don't have to parse the text: receipted_message_id and message_state.
            OptionalParameter.Receipted_message_id(r.messageId),
            OptionalParameter.Message_state(messageStateByte(r.state)),
        )
    }

    private fun jsmppState(s: ReportState) = when (s) {
        ReportState.DELIVRD -> DeliveryReceiptState.DELIVRD
        ReportState.UNDELIV -> DeliveryReceiptState.UNDELIV
        ReportState.EXPIRED -> DeliveryReceiptState.EXPIRED
        ReportState.REJECTD -> DeliveryReceiptState.REJECTD
        ReportState.DELETED -> DeliveryReceiptState.DELETED
        ReportState.UNKNOWN -> DeliveryReceiptState.UNKNOWN
    }

    /** message_state values from SMPP 3.4 section 5.2.28. */
    private fun messageStateByte(s: ReportState): Byte = when (s) {
        ReportState.DELIVRD -> 2
        ReportState.EXPIRED -> 3
        ReportState.DELETED -> 4
        ReportState.UNDELIV -> 5
        ReportState.UNKNOWN -> 7
        ReportState.REJECTD -> 8
    }
}
