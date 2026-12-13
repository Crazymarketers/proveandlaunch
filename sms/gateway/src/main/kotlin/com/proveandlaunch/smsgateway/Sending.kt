// The outbound side, as the rest of the gateway sees it. This first step ships only the loopback sender; SMPP
// client connections to licensed partners (with failover between them) come in a later step behind this interface.
package com.proveandlaunch.smsgateway

import com.proveandlaunch.smsgateway.queue.QueuedMessage

/** The final states a delivery report can carry, named as in SMPP 3.4 appendix B. */
enum class ReportState { DELIVRD, UNDELIV, EXPIRED, REJECTD, DELETED, UNKNOWN }

/** What happened to one message. [error] is the network's or partner's code, passed to the client as "err:". */
data class SendOutcome(val state: ReportState, val error: Int = 0)

/** Hands an accepted message to a route. Implementations must time out rather than hang (shared rules, Integrations). */
fun interface MessageSender {
    fun send(msg: QueuedMessage): SendOutcome
}

/**
 * Development and tests only: every message "delivers" at once without leaving the server. Main refuses to start
 * with it unless SMSGW_MODE=dev, so it can never swallow real traffic.
 */
class LoopbackSender : MessageSender {
    override fun send(msg: QueuedMessage) = SendOutcome(ReportState.DELIVRD)
}

/** Where a message's progress is recorded (the database in production; nowhere in development mode). */
fun interface StatusSink {
    /** Records that message [dbId] reached [status] (the database's words: submitted, delivered, failed, ...). */
    fun record(dbId: Long, status: String, errorCode: String?)
}

/** The database's word for a report state. */
fun ReportState.statusWord(): String = when (this) {
    ReportState.DELIVRD -> "delivered"; ReportState.UNDELIV -> "failed"; ReportState.EXPIRED -> "expired"
    ReportState.REJECTD -> "rejected"; ReportState.DELETED -> "cancelled"; ReportState.UNKNOWN -> "unknown"
}
