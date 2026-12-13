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
 * Development, local and staging only: every message gets [state] at once without leaving the server. Main allows it
 * in database mode only for SMSGW_ENV local or staging, and there it reports UNKNOWN, never a delivery that didn't
 * happen (finding S-035).
 */
class LoopbackSender(private val state: ReportState = ReportState.DELIVRD) : MessageSender {
    override fun send(msg: QueuedMessage) = SendOutcome(state)
}

/**
 * Production: the database side of sending. [claim] moves a message to submitting before it leaves and says whether
 * this gateway got it; [scan] passes every open message accepted before [before] (all when null) that [known]
 * doesn't already hold to [add], which returns false when the queue is full. Returns how many were added.
 */
interface Durable {
    fun claim(dbId: Long): Boolean
    fun scan(before: java.time.Instant?, known: (Long) -> Boolean, add: (QueuedMessage) -> Boolean): Int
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
