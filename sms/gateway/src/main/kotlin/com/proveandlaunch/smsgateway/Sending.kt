// The outbound side, as the rest of the gateway sees it. This first step ships only the loopback sender; SMPP
// client connections to licensed partners (with failover between them) come in a later step behind this interface.
package com.proveandlaunch.smsgateway

import com.proveandlaunch.smsgateway.queue.QueuedMessage

/** The final states a delivery report can carry, named as in SMPP 3.4 appendix B. */
enum class ReportState { DELIVRD, UNDELIV, EXPIRED, REJECTD, DELETED, UNKNOWN }

/**
 * What happened to one message. When [partnerRef] is set the message was handed to partner [partnerId] and its final
 * state comes later in a delivery report; [state] is then ignored. Otherwise [state] is final now. [error] is the
 * network's or partner's code, passed to the client as "err:". [cost] is what the partner charges us, in thousandths
 * of [costCurrency]'s minor unit, for all its parts.
 */
data class SendOutcome(
    val state: ReportState,
    val error: Int = 0,
    val partnerId: String? = null,
    val partnerRef: String? = null,
    val cost: Long? = null,
    val costCurrency: String? = null,
    /** Set when a partner took part of the message but [state] is final now (only some parts went): kept for the record. */
    val partnerRefSent: String? = null,
) {
    val submitted: Boolean get() = partnerRef != null

    companion object {
        fun submitted(partnerId: String, partnerRef: String, cost: Long?, currency: String?) =
            SendOutcome(ReportState.UNKNOWN, 0, partnerId, partnerRef, cost, currency)
    }
}

/** Hands an accepted message to a route. Implementations must time out rather than hang (shared rules, Integrations). */
fun interface MessageSender {
    fun send(msg: QueuedMessage): SendOutcome

    /** Whether a route for [msg] is up now. If not, the gateway keeps it queued instead of claiming and failing it. */
    fun ready(msg: QueuedMessage): Boolean = true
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

    /**
     * Applies a partner's report straight to the database (gw_report) for a message this gateway no longer holds in
     * memory; null when the partner's id is unknown (not yet recorded, or not ours).
     */
    fun report(receipt: PartnerReceipt): ReportedMessage? = null
}

/** Where a message's progress is recorded (the database in production; nowhere in development mode). */
fun interface StatusSink {
    /** Records that message [dbId] reached [status] (the database's words: submitted, delivered, failed, ...). */
    fun record(dbId: Long, status: String, errorCode: String?)

    /** Records that message [dbId] was handed to a partner, with the partner's id for it and what it cost us. */
    fun recordSubmitted(dbId: Long, partnerId: String, partnerRef: String, cost: Long?, currency: String?) = record(dbId, "submitted", null)
}

/**
 * A reply from a phone (MO) that a partner passed on: the number or short code it was sent to, the phone's number as
 * the partner gave it (digits; a national one is made international by the database, from the reply number's
 * country), and its text (one part as received; a reply in several parts arrives as several). Stored by db/PgInbound.
 */
data class PartnerInbound(val partnerId: String, val to: String, val from: String, val text: String)

/** A delivery report from a partner, as the gateway hands it on. */
data class PartnerReceipt(val partnerId: String, val partnerRef: String, val state: ReportState, val error: Int)

/** What the database knows about a message a partner reported on (after a restart, when memory has nothing). */
data class ReportedMessage(val dbId: Long, val ref: String, val accountId: String, val door: String, val source: String,
                           val destination: Long, val parts: Int, val acceptedAt: java.time.Instant, val wantsReceipt: Boolean,
                           /** The status the database settled on, which is what the customer is told. */
                           val state: ReportState = ReportState.UNKNOWN)

/** A database status as a report state (cancelled reads as DELETED, as SMPP names it). */
fun reportStateOf(status: String): ReportState = when (status) {
    "delivered" -> ReportState.DELIVRD; "failed" -> ReportState.UNDELIV; "expired" -> ReportState.EXPIRED
    "rejected" -> ReportState.REJECTD; "cancelled" -> ReportState.DELETED; else -> ReportState.UNKNOWN
}

/** The database's word for a report state. */
fun ReportState.statusWord(): String = when (this) {
    ReportState.DELIVRD -> "delivered"; ReportState.UNDELIV -> "failed"; ReportState.EXPIRED -> "expired"
    ReportState.REJECTD -> "rejected"; ReportState.DELETED -> "cancelled"; ReportState.UNKNOWN -> "unknown"
}

/** A partner's report as our status: a message the partner deleted never reached the phone, so it failed. */
fun ReportState.reportWord(): String = if (this == ReportState.DELETED) "failed" else statusWord()
