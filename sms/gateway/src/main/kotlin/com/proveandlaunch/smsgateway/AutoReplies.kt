// Sends the automatic answers to HELP and STOP (migration 0109, IND-024). The database decides whether one is due
// (messaging.gw_auto_reply, called by db/PgInbound right after the reply is stored); this only sends it, off the
// partner's receive thread, so a slow partner never holds up the replies and reports arriving on that bind.
package com.proveandlaunch.smsgateway

import com.proveandlaunch.smsgateway.billing.Money
import com.proveandlaunch.smsgateway.ops.AuditSink
import com.proveandlaunch.smsgateway.partners.Attempt
import com.proveandlaunch.smsgateway.partners.PartnerConnection
import com.proveandlaunch.smsgateway.policy.BlockedCountries
import com.proveandlaunch.smsgateway.policy.ContentFilter
import com.proveandlaunch.smsgateway.policy.RuleLevel
import com.proveandlaunch.smsgateway.queue.QueuedMessage
import com.proveandlaunch.smsgateway.text.SmsText
import java.time.Clock
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

/** One answer: back on [partnerId], from the number the phone texted ([sender]), to [msisdn] in [country] (the phone's). */
data class AutoReply(val partnerId: String, val sender: String, val msisdn: Long, val country: String, val body: String)

/**
 * One thread and at most [backlog] answers waiting: past that an answer is dropped and logged (a burst of HELPs is
 * what a pumping script looks like, and the database already caps each business at 500 a day). Each answer goes once,
 * on the partner it came from; it is not retried elsewhere, as another partner may not carry that number. Not charged
 * to the business and not stored as a message: the audit log records each one. Checked again just before it goes
 * (S-362, S-365): never to a blocked country, and never with the super admin's spam, blocked or held words, which the
 * business's own wording could carry.
 */
class AutoReplies(
    private val connection: (String) -> PartnerConnection?,
    private val audit: AuditSink,
    private val clock: Clock,
    private val blocked: BlockedCountries = BlockedCountries(),
    private val filter: ContentFilter = ContentFilter(emptyList()),
    backlog: Int = 200,
) : AutoCloseable {
    private val pool = ThreadPoolExecutor(1, 1, 0, TimeUnit.MILLISECONDS, ArrayBlockingQueue(backlog),
        { r -> Thread.ofPlatform().daemon(true).name("smsgw-auto-replies").unstarted(r) })

    /** Queues [r] to send; never blocks the caller. */
    fun send(r: AutoReply) {
        try { pool.execute { deliver(r) } } catch (_: java.util.concurrent.RejectedExecutionException) {
            audit.record("auto_reply.dropped", mapOf("partner" to r.partnerId, "reason" to "backlog"))
        }
    }

    internal fun deliver(r: AutoReply) {
        if (blocked.isBlocked(r.country)) { audit.record("auto_reply.not_sent", mapOf("partner" to r.partnerId, "reason" to "country blocked")); return }
        if (filter.check(r.body, MessageClass.TRANSACTIONAL).level in STOPPED) {
            audit.record("auto_reply.not_sent", mapOf("partner" to r.partnerId, "reason" to "content rule")); return
        }
        val link = connection(r.partnerId)
        if (link == null || !link.isUp()) { audit.record("auto_reply.not_sent", mapOf("partner" to r.partnerId, "reason" to "partner down")); return }
        val now = clock.instant()
        // Transactional priority: a service answer, never held for promotion hours. The ids are only for the logs.
        val msg = QueuedMessage("auto-" + java.util.UUID.randomUUID(), "auto-reply", "auto-reply", MessageClass.TRANSACTIONAL, r.sender, r.msisdn,
            r.country, null, SmsText.fromString(r.body), Money(0, "NGN"), now, now, false)
        val outcome = try { link.submit(msg) } catch (e: Exception) { Attempt.Permanent(-1, e.javaClass.simpleName) }
        audit.record(if (outcome is Attempt.Sent) "auto_reply.sent" else "auto_reply.not_sent",
            mapOf("partner" to r.partnerId, "country" to r.country, "result" to outcome.javaClass.simpleName))
    }

    private companion object { val STOPPED = setOf(RuleLevel.SPAM, RuleLevel.BLOCK, RuleLevel.HOLD) }

    override fun close() { pool.shutdown(); pool.awaitTermination(5, TimeUnit.SECONDS) }
}
