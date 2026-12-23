// The campaign feeder (step 7, sms/design/queuing.md): releases the numbers of running campaigns into the gateway at
// each campaign's speed, through the same AcceptPipeline as SMPP and the HTTP API, so a campaign gets exactly the same
// checks, prices and charge-at-acceptance as any other message. It loads only the next second's worth of numbers, so
// a million-number campaign costs almost no memory, and it stops feeding before the queue fills so codes and alerts
// from other doors still get in (back-pressure: campaigns slow first).
package com.proveandlaunch.smsgateway.campaign

import com.proveandlaunch.smsgateway.MessageClass
import com.proveandlaunch.smsgateway.SmppAccount
import com.proveandlaunch.smsgateway.SmppStatus
import com.proveandlaunch.smsgateway.accept.AcceptPipeline
import com.proveandlaunch.smsgateway.accept.AcceptResult
import com.proveandlaunch.smsgateway.accept.SubmitRequest
import com.proveandlaunch.smsgateway.auth.IpAllowList
import com.proveandlaunch.smsgateway.ops.AuditSink
import com.proveandlaunch.smsgateway.policy.PromoHours
import com.proveandlaunch.smsgateway.policy.RuleLevel
import com.proveandlaunch.smsgateway.policy.SenderName
import com.proveandlaunch.smsgateway.policy.TokenBucket
import com.proveandlaunch.smsgateway.text.SmsText
import java.time.Clock
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * A running campaign, as messaging.gw_campaigns_due gives it. [textEnc] opens with the business's text key; [perMinute]
 * is already the lowest of the business's speed and the platform's ceilings. [reviewed]: the super admin released it
 * after a hold, so held rules don't hold it again.
 */
data class Campaign(val id: String, val tenantId: String, val sender: String, val cls: MessageClass, val textEnc: String,
                    val perMinute: Int, val canText: Boolean, val senders: Set<String>, val reviewed: Boolean = false)

/**
 * One waiting number of a campaign, in upload order. [ref] is the message id it gets, fixed when it was added, and
 * [accepted] says it already became a message before a restart (the gateway stopped before marking it).
 */
data class Recipient(val seq: Int, val msisdn: Long, val ref: String? = null, val accepted: Boolean = false)

/** The campaigns' side of the database (Postgres in production, memory in tests). */
interface CampaignStore {
    fun due(): List<Campaign>
    fun take(campaignId: String, limit: Int): List<Recipient>
    /** Records results ([seq] to accepted or refused); [pause] stops it with that reason. Returns the new status. */
    fun mark(campaignId: String, results: List<Pair<Int, Boolean>>, pause: String?): String
}

class CampaignFeeder(
    private val store: CampaignStore,
    private val pipeline: AcceptPipeline,
    /** Opens a campaign's text: (tenant, ref "campaign:<id>", ciphertext) to text. */
    private val openText: (String, String, String) -> String,
    private val audit: AuditSink,
    private val clock: Clock,
    private val promoHours: PromoHours = PromoHours(),
    /** The most numbers one business releases in one round (one second), over all its campaigns (finding S-070). */
    private val maxPerRound: Int = 500,
    /** Feeding pauses while the gateway's queue holds more than this, leaving room for other doors. */
    private val queueRoom: () -> Boolean = { true },
    private val currency: String = "UCR",
    everyMs: Long = 1_000,
) : AutoCloseable {
    private val buckets = ConcurrentHashMap<String, Pair<Int, TokenBucket>>()
    private val texts = ConcurrentHashMap<String, String>()
    /** Rounds in a row that failed with an error, per campaign; three pause it (finding S-070). */
    private val failures = ConcurrentHashMap<String, Int>()
    private val timer = Executors.newSingleThreadScheduledExecutor(Thread.ofPlatform().name("smsgw-campaigns").daemon(true).factory())

    init {
        if (everyMs > 0) timer.scheduleWithFixedDelay({
            runCatching { runOnce() }.onFailure { audit.record("campaign.round_failed", mapOf("error" to it.javaClass.simpleName)) }
        }, everyMs, everyMs, TimeUnit.MILLISECONDS)
    }

    /** One round over every running campaign. Returns how many numbers were accepted. */
    fun runOnce(): Int {
        var accepted = 0
        val due = store.due()
        // Forget campaigns that ended, so their buckets and texts don't stay in memory.
        val live = due.map { it.id }.toSet()
        buckets.keys.retainAll(live); texts.keys.retainAll(live); failures.keys.retainAll(live)
        // The database lists businesses interleaved; each business shares one round's allowance over its campaigns, so
        // a business with many campaigns gets no more than one with a single campaign.
        val left = HashMap<String, Int>()
        for (c in due) {
            if (!queueRoom()) break
            val allowance = left.getOrPut(c.tenantId) { maxPerRound }
            if (allowance <= 0) continue
            // One campaign that fails (a text that won't open, a database blip) never stops the others.
            val n = try { feed(c, allowance).also { failures.remove(c.id) } } catch (e: Exception) {
                val times = failures.merge(c.id, 1, Int::plus)!!
                audit.record("campaign.failed", mapOf("campaign" to c.id, "error" to e.javaClass.simpleName, "times" to times))
                if (times >= 3) runCatching { store.mark(c.id, emptyList(), "failing") }
                    .onSuccess { audit.record("campaign.paused", mapOf("campaign" to c.id, "why" to "failing")) }
                0
            }
            left[c.tenantId] = allowance - n
            accepted += n
        }
        return accepted
    }

    private fun pause(c: Campaign, why: String, results: List<Pair<Int, Boolean>> = emptyList()): Int {
        store.mark(c.id, results, why)
        audit.record("campaign.paused", mapOf("campaign" to c.id, "why" to why))
        return results.count { it.second }
    }

    private fun feed(c: Campaign, allowance: Int): Int {
        if (!c.canText) return pause(c, "not_allowed")
        // Promotions wait for promo hours and pause overnight (Nigeria's hours, migration 0108): numbers stay waiting,
        // rather than being accepted and charged now and held until morning. Campaigns go to Nigerian numbers today;
        // a number in another country with hours is still held by the pipeline until its own opening time.
        val now = clock.instant()
        if (c.cls == MessageClass.MARKETING && promoHours.releaseAt(now, "NG") != now) return 0
        val text = texts.getOrPut(c.id) { openText(c.tenantId, "campaign:${c.id}", c.textEnc) }
        // The whole campaign's text and sender, checked once before any number (finding S-069): a blocked text or
        // sender pauses it, and a held one waits for the super admin instead of charging and holding every number.
        if (!SenderName.valid(c.sender.trim())) return pause(c, "bad_sender")
        when (pipeline.reviewText(c.sender, text, c.cls)) {
            RuleLevel.BLOCK -> return pause(c, "blocked")
            RuleLevel.HOLD -> if (!c.reviewed) return pause(c, "review")
            else -> {}
        }
        // The campaign's speed: per_minute spread over the minute, at most one second's worth at once.
        val perSecond = c.perMinute / 60.0
        val bucket = buckets.compute(c.id) { _, old ->
            if (old != null && old.first == c.perMinute) old else c.perMinute to TokenBucket(perSecond, maxOf(1, kotlin.math.ceil(perSecond).toInt()), clock)
        }!!.second
        var n = 0
        while (n < allowance && bucket.tryTake()) n++
        if (n == 0) return 0
        val batch = store.take(c.id, n)
        if (batch.isEmpty()) { store.mark(c.id, emptyList(), null); return 0 }
        val message = SmsText.fromString(text)
        val account = SmppAccount(
            id = c.id, tenantId = c.tenantId, systemId = "campaign", passwordHash = "",
            allowedIps = IpAllowList.parse(emptyList()), maxBinds = 0, tps = c.perMinute / 60.0, burst = maxPerRound,
            senders = c.senders, countries = null, classes = setOf(c.cls), defaultClass = c.cls, currency = currency,
            // Room in the queue per campaign: one round's worth, so a stuck partner slows the campaign, not the
            // gateway. A business runs at most a few campaigns at once (campaign_limits.max_running).
            maxQueued = 10_000, active = true, door = "web",
        )
        val results = ArrayList<Pair<Int, Boolean>>(batch.size)
        var stop: String? = null
        // Why numbers were refused, counted by reason, so the ops log shows a campaign burning through bad numbers.
        val refused = HashMap<String, Int>()
        for (r in batch) {
            // Accepted before a restart: done, without the checks again (a new DND entry must not undo a charge).
            if (r.accepted) { results += r.seq to true; continue }
            if (!queueRoom()) break
            val res = pipeline.accept(account, SubmitRequest(c.sender, r.msisdn.toString(), c.cls.name.lowercase(), message, wantsReceipt = false,
                ref = r.ref, reviewed = c.reviewed))
            if (res is AcceptResult.Accepted) { results += r.seq to true; continue }
            val rej = res as AcceptResult.Rejected
            when (rej.status) {
                // Busy or a blip: leave this number waiting and try again next round.
                in TRY_AGAIN -> break
                // About this number only: counted as refused, and the campaign goes on.
                in PER_NUMBER -> { results += r.seq to false; refused.merge(rej.reason, 1, Int::plus) }
                // About the whole campaign (finding S-068): out of credit, paused or stopped meanwhile, the sender or
                // class no longer allowed, a rule that blocks it. The campaign pauses with this number still waiting,
                // so nothing is lost when the business fixes it and resumes.
                else -> { stop = CAMPAIGN_WIDE[rej.status] ?: "refused"; break }
            }
        }
        val status = store.mark(c.id, results, stop)
        if (stop != null) audit.record("campaign.paused", mapOf("campaign" to c.id, "why" to stop))
        if (refused.isNotEmpty()) audit.record("campaign.refused", mapOf("campaign" to c.id, "counts" to refused.toString()))
        if (status == "done") audit.record("campaign.done", mapOf("campaign" to c.id))
        return results.count { it.second }
    }

    override fun close() { timer.shutdownNow() }

    private companion object {
        val TRY_AGAIN = setOf(SmppStatus.ESME_RMSGQFUL, SmppStatus.ESME_RTHROTTLED, SmppStatus.ESME_RSYSERR)
        /** Refusals that are about one number: not a phone number, no price for its country, DND, id already used. */
        val PER_NUMBER = setOf(SmppStatus.ESME_RINVDSTADR, SmppStatus.VENDOR_DND, SmppStatus.ESME_RSUBMITFAIL)
        /** Refusals that are about the campaign, and the reason it pauses with (shown to the business). */
        val CAMPAIGN_WIDE = mapOf(
            SmppStatus.VENDOR_NO_CREDIT to "no_credit",
            SmppStatus.ESME_RBINDFAIL to "not_running",
            SmppStatus.ESME_RINVSERTYP to "not_allowed",
            SmppStatus.ESME_RINVSRCADR to "bad_sender",
            SmppStatus.VENDOR_BLOCKED_CONTENT to "blocked",
            SmppStatus.ESME_RINVMSGLEN to "bad_text",
        )
    }
}
