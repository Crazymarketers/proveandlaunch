// The one re-send of a transactional or one-time-code message through another partner (sms/design/routing-and-failover.md,
// Failover: "No report within the class's wait time, OTP or transactional").
package com.proveandlaunch.smsgateway.partners

import com.proveandlaunch.smsgateway.StatusSink
import com.proveandlaunch.smsgateway.ops.AuditSink
import com.proveandlaunch.smsgateway.queue.QueuedMessage

/** A message due its re-send, with the partner it first went to (to avoid) and that partner's reference for it. */
data class DueResend(val msg: QueuedMessage, val firstPartner: String, val firstRef: String = "")

/** Where due re-sends come from: messaging.gw_resend_due in production, which takes each message once, ever. */
fun interface ResendSource {
    fun due(limit: Int): List<DueResend>
    /**
     * Whether a taken message should still go, asked just before sending it (finding S-113): still waiting for its
     * report, not about to expire, and its business may still text. True by default for sources with no database.
     */
    fun stillDue(dbId: Long): Boolean = true
}

/**
 * Every [intervalMs], takes the messages due a re-send and sends each through any other partner on its route. The
 * database decides what is due (class, wait, age, expiry, never twice) and records the first partner, so a crash
 * between taking and sending loses only that one re-send, never sends twice. What happens to each is logged with
 * ids only, never the number or text:
 * - sent: recorded with gw_mark, so the message's route moves to the new partner and its report counts;
 * - not sent (no other partner, all busy, or the other partner refused): the message stays with the first partner,
 *   whose report still decides. A re-send is extra help, so its failure never fails the message.
 * The business is never charged again: the charge was taken when the message was accepted.
 */
class Resender(
    private val source: ResendSource,
    private val sender: RoutingSender,
    private val status: StatusSink,
    private val audit: AuditSink,
    private val intervalMs: Long = 30_000,
    // Small batches, so the last message of a batch isn't sent long after it was judged due (S-113).
    private val batch: Int = 20,
    /** Called before each re-send with the first partner and its reference: Gateway.forgetInFlight (finding S-107). */
    private val onTaken: (partnerId: String, partnerRef: String) -> Unit = { _, _ -> },
) : AutoCloseable {
    @Volatile private var running = true
    private var thread: Thread? = null

    /** One pass: returns how many messages went out again. */
    fun runOnce(): Int {
        var sent = 0
        for (d in source.due(batch)) {
            val dbId = d.msg.dbId ?: continue
            if (!source.stillDue(dbId)) { audit.record("resend.skipped", mapOf("message" to d.msg.messageId, "from" to d.firstPartner)); continue }
            onTaken(d.firstPartner, d.firstRef)
            val out = sender.send(d.msg, setOf(d.firstPartner))
            if (out.submitted) {
                status.recordSubmitted(dbId, out.partnerId!!, out.partnerRef!!, out.cost, out.costCurrency)
                audit.record("resend.sent", mapOf("message" to d.msg.messageId, "from" to d.firstPartner, "to" to out.partnerId))
                sent++
            } else {
                audit.record("resend.not_sent", mapOf("message" to d.msg.messageId, "from" to d.firstPartner, "error" to out.error))
            }
        }
        return sent
    }

    /** Starts the loop on its own platform thread (jSMPP blocks, so not a virtual one). Any failure keeps it going. */
    fun start(): Resender {
        thread = Thread.ofPlatform().daemon(true).name("smsgw-resender").start {
            var failing = false
            while (running) {
                try { Thread.sleep(intervalMs) } catch (_: InterruptedException) { return@start }
                try {
                    runOnce()
                    if (failing) { failing = false; audit.record("resend.recovered", emptyMap()) }
                } catch (e: Exception) {
                    if (!failing) { failing = true; audit.record("resend.failed", mapOf("error" to e.javaClass.simpleName)) }
                }
            }
        }
        return this
    }

    override fun close() { running = false; thread?.interrupt() }
}
