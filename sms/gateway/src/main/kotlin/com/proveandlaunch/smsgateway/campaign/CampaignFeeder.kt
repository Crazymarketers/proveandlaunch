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
import com.proveandlaunch.smsgateway.policy.TokenBucket
import com.proveandlaunch.smsgateway.text.SmsText
import java.time.Clock
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** A running campaign, as messaging.gw_campaigns_due gives it. [textEnc] opens with the business's text key. */
data class Campaign(val id: String, val tenantId: String, val sender: String, val cls: MessageClass, val textEnc: String,
                    val perMinute: Int, val canText: Boolean, val senders: Set<String>)

/** One waiting number of a campaign, in upload order. */
data class Recipient(val seq: Int, val msisdn: Long)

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
    /** The most numbers one campaign releases in one round (one second). */
    private val maxPerRound: Int = 500,
    /** Feeding pauses while the gateway's queue holds more than this, leaving room for other doors. */
    private val queueRoom: () -> Boolean = { true },
    private val currency: String = "UCR",
    everyMs: Long = 1_000,
) : AutoCloseable {
    private val buckets = ConcurrentHashMap<String, Pair<Int, TokenBucket>>()
    private val texts = ConcurrentHashMap<String, String>()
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
        buckets.keys.retainAll(live); texts.keys.retainAll(live)
        for (c in due) {
            if (!queueRoom()) break
            accepted += feed(c)
        }
        return accepted
    }

    private fun feed(c: Campaign): Int {
        if (!c.canText) { store.mark(c.id, emptyList(), "not_allowed"); audit.record("campaign.paused", mapOf("campaign" to c.id, "why" to "not_allowed")); return 0 }
        // Promotions wait for promo hours and pause overnight (owner's 08:00-20:00 Lagos rule): numbers stay waiting,
        // rather than being accepted and charged now and held until morning.
        val now = clock.instant()
        if (c.cls == MessageClass.MARKETING && promoHours.releaseAt(now, "NG") != now) return 0
        // The campaign's speed: per_minute spread over the minute, at most one second's worth at once.
        val perSecond = c.perMinute / 60.0
        val bucket = buckets.compute(c.id) { _, old ->
            if (old != null && old.first == c.perMinute) old else c.perMinute to TokenBucket(perSecond, maxOf(1, kotlin.math.ceil(perSecond).toInt()), clock)
        }!!.second
        var n = 0
        while (n < maxPerRound && bucket.tryTake()) n++
        if (n == 0) return 0
        val batch = store.take(c.id, n)
        if (batch.isEmpty()) { store.mark(c.id, emptyList(), null); return 0 }
        val text = texts.getOrPut(c.id) { openText(c.tenantId, "campaign:${c.id}", c.textEnc) }
        val message = SmsText.fromString(text)
        val account = SmppAccount(
            id = c.id, tenantId = c.tenantId, systemId = "campaign", passwordHash = "",
            allowedIps = IpAllowList.parse(emptyList()), maxBinds = 0, tps = c.perMinute / 60.0, burst = maxPerRound,
            senders = c.senders, countries = null, classes = setOf(c.cls), defaultClass = c.cls, currency = currency,
            // Room in the queue per campaign: one round's worth, so a stuck partner slows the campaign, not the gateway.
            maxQueued = 10_000, active = true, door = "web",
        )
        val results = ArrayList<Pair<Int, Boolean>>(batch.size)
        var pause: String? = null
        // Why numbers were refused, counted by status, so the ops log shows a campaign burning through bad numbers.
        val refused = HashMap<String, Int>()
        for (r in batch) {
            if (!queueRoom()) break
            val res = pipeline.accept(account, SubmitRequest(c.sender, r.msisdn.toString(), c.cls.name.lowercase(), message, wantsReceipt = false,
                ref = campaignRef(c.id, r.seq)))
            when {
                res is AcceptResult.Accepted -> results += r.seq to true
                // Out of credit: stop here with the rest still waiting, so a top-up and Resume carries on.
                res is AcceptResult.Rejected && res.status == SmppStatus.VENDOR_NO_CREDIT -> { pause = "no_credit"; break }
                // Busy or a blip: leave this number waiting and try again next round.
                res is AcceptResult.Rejected && res.status in TRY_AGAIN -> break
                else -> {
                    results += r.seq to false
                    val why = (res as? AcceptResult.Rejected)?.reason ?: res.javaClass.simpleName
                    refused.merge(why, 1, Int::plus)
                }
            }
        }
        val status = store.mark(c.id, results, pause)
        if (refused.isNotEmpty()) audit.record("campaign.refused", mapOf("campaign" to c.id, "counts" to refused.toString()))
        if (pause != null) audit.record("campaign.paused", mapOf("campaign" to c.id, "why" to pause))
        if (status == "done") audit.record("campaign.done", mapOf("campaign" to c.id))
        return results.count { it.second }
    }

    override fun close() { timer.shutdownNow() }

    companion object {
        /**
         * The message id for one number of a campaign: the first 8 bytes of SHA-256("<campaign>:<seq>"). The same
         * number always gets the same id, so a gateway that stopped after accepting it but before marking it done
         * takes it again as a duplicate (no second charge or send) instead of a new message.
         */
        fun campaignRef(campaignId: String, seq: Int): String =
            java.util.HexFormat.of().formatHex(java.security.MessageDigest.getInstance("SHA-256").digest("$campaignId:$seq".toByteArray(Charsets.UTF_8)), 0, 8)

        private val TRY_AGAIN = setOf(SmppStatus.ESME_RMSGQFUL, SmppStatus.ESME_RTHROTTLED, SmppStatus.ESME_RSYSERR)
    }
}
