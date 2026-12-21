// Sending through a partner that only offers an HTTP API (owner, 21 Dec 2026: "We need to get SMS through third party
// who provide HTTP as their connection ... when we're buying SMS from them"). Same contract as SMPP partners
// (PartnerConnection), so routing, failover, costs, demotion and re-sends work unchanged. Its delivery reports
// arrive at our report address (HttpApi, /v1/partner-reports/...) and are read with [readReports].
package com.proveandlaunch.smsgateway.partners

import com.proveandlaunch.smsgateway.PartnerReceipt
import com.proveandlaunch.smsgateway.ReportState
import com.proveandlaunch.smsgateway.db.jsonString
import com.proveandlaunch.smsgateway.http.JsonReader
import com.proveandlaunch.smsgateway.ops.AuditSink
import com.proveandlaunch.smsgateway.policy.TokenBucket
import com.proveandlaunch.smsgateway.queue.QueuedMessage
import java.net.URLDecoder
import java.net.URLEncoder
import java.time.Clock
import java.time.Instant
import java.util.Base64
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.SSLContext

/**
 * One HTTP partner. [secret] is its API key or password (sealed in the database, opened only here, never logged).
 * [reportUrl] is the address the partner posts reports to, when it takes one per message. At most [Partner.window]
 * requests at once and [Partner.tps] a second. After [FAILS_TO_REST] failed connections in a row the partner rests
 * for [REST_SECONDS] and counts as down, so the router moves on and the health check raises the alert.
 */
class HttpPartnerLink(
    override val partner: Partner,
    val profile: HttpProfile,
    private val secret: String,
    private val audit: AuditSink,
    private val clock: Clock,
    private val reportUrl: String?,
    tls: SSLContext?,
    allowLocal: Boolean = false,
) : PartnerConnection {
    private val http = PinnedHttp(partner.host, partner.port, tls, allowLocal, partner.privateLink)
    private val bucket = TokenBucket(partner.tps.toDouble(), partner.tps.coerceAtLeast(1), clock)
    private val inFlight = Semaphore(partner.window)
    private val fails = AtomicInteger()
    @Volatile private var restUntil: Instant = Instant.EPOCH
    @Volatile private var open = true

    /** Reports this partner may push at us: four times its sending speed, at least 50 a second (as SMPP, S-043). */
    val reportBucket = (partner.tps * 4).coerceAtLeast(REPORT_BURST_MIN).let { TokenBucket(it.toDouble(), it, clock) }

    override fun isUp(): Boolean = open && clock.instant().isAfter(restUntil)
    override fun bindsUp(): Int = if (isUp()) 1 else 0

    /**
     * One request for the whole text: an HTTP partner splits it itself, so every part is "sent" when it says yes.
     * Busy answers (429, 503) and failed connections go to the next partner; a timeout or a 500/502/504 after the
     * request was written might have been taken, so it ends as unknown and is never sent elsewhere (that could send
     * twice). Any other 4xx is the partner refusing this message.
     */
    override fun submit(msg: QueuedMessage): Attempt {
        if (!isUp()) return Attempt.Temporary(0x08, "resting")
        // A part a client split itself carries a header only SMPP can send; another (SMPP) partner may take it.
        if (msg.message.concat != null) return Attempt.Temporary(0x45, "client-split part")
        if (!take(1_000)) return Attempt.Temporary(0x58, "our limit for this partner")
        if (!inFlight.tryAcquire(2, TimeUnit.SECONDS)) return Attempt.Temporary(0x14, "too many at once")
        try {
            val (type, body, headers) = build(msg)
            val answer = try {
                http.request("POST", path(), type, body, headers)
            } catch (e: NotSentException) {
                failed(e.message ?: "not sent"); return Attempt.Temporary(0x08, "not reached")
            } catch (e: Exception) {
                audit.record("partner.http_no_answer", mapOf("partner" to partner.id, "message" to msg.messageId, "error" to e.javaClass.simpleName))
                return Attempt.Permanent(-1, "no answer")
            }
            fails.set(0)
            return when (answer.status) {
                in 200..299 -> sent(msg, answer.body)
                // Only 429 surely means "not taken". A 503 can come from a proxy after the partner took it (S-351), so it
                // is unclear like other 5xx and never goes to a second partner.
                429 -> Attempt.Temporary(0x58, "partner busy")
                in 500..599 -> { audit.record("partner.http_unclear", mapOf("partner" to partner.id, "message" to msg.messageId, "status" to answer.status)); Attempt.Permanent(-1, "unclear") }
                401, 403 -> { audit.record("partner.http_refused_login", mapOf("partner" to partner.id, "status" to answer.status)); failed("login refused"); Attempt.Temporary(0x0F, "login refused") }
                in 400..499 -> {
                    audit.record("partner.http_refused", mapOf("partner" to partner.id, "message" to msg.messageId, "status" to answer.status))
                    Attempt.Permanent(HTTP_REFUSED, "partner refused ${answer.status}")
                }
                // 1xx are skipped by PinnedHttp; a 3xx is never followed (no redirects to unchecked addresses) and says
                // nothing about whether it was taken.
                else -> { audit.record("partner.http_unclear", mapOf("partner" to partner.id, "message" to msg.messageId, "status" to answer.status)); Attempt.Permanent(-1, "unclear") }
            }
        } finally { inFlight.release() }
    }

    /** The partner's id for an accepted message, or unknown when it said yes but gave no usable id. */
    private fun sent(msg: QueuedMessage, body: String): Attempt {
        val raw = runCatching { HttpProfile.at(JsonReader(body, maxDepth = 8, maxString = 2_000, maxItems = 1_000).read(), profile.id) }.getOrNull()
        val id = when (raw) { is String -> raw; is Long, is Int -> raw.toString(); else -> null }?.trim()
        if (id == null || !PartnerIds.valid(id)) {
            audit.record("partner.bad_id", mapOf("partner" to partner.id, "message" to msg.messageId))
            return Attempt.Permanent(-2, "unusable partner id")
        }
        return Attempt.Sent(PartnerIds.fromSubmit(partner.idFormat, id), msg.message.parts, msg.message.parts)
    }

    /** Content type, body and headers for one message, laid out as the profile says. */
    internal fun build(msg: QueuedMessage): Triple<String, ByteArray, Map<String, String>> {
        val fields = LinkedHashMap<String, String>()
        fields.putAll(profile.extra)
        fields[profile.to] = (if (profile.number == "plus") "+" else "") + msg.destination
        fields[profile.from] = msg.source
        fields[profile.text] = msg.message.text
        profile.ref?.let { fields[it] = msg.messageId }
        if (profile.reportUrl != null && reportUrl != null) fields[profile.reportUrl] = reportUrl
        val headers = LinkedHashMap<String, String>()
        when (profile.auth) {
            "bearer" -> headers["Authorization"] = "Bearer $secret"
            "basic" -> headers["Authorization"] = "Basic " + Base64.getEncoder().encodeToString("${partner.systemId}:$secret".toByteArray())
            "header" -> headers[profile.authName!!] = secret
            "body" -> fields[profile.authName!!] = secret
        }
        return if (profile.body == "form") {
            Triple("application/x-www-form-urlencoded",
                fields.entries.joinToString("&") { (k, v) -> "${enc(k)}=${enc(v)}" }.toByteArray(), headers)
        } else {
            Triple("application/json", nest(fields).toByteArray(), headers)
        }
    }

    /** `{system_id}` in the path is the partner login (some APIs put the account in the address). */
    private fun path() = profile.path.replace("{system_id}", enc(partner.systemId))

    private fun failed(why: String) {
        if (fails.incrementAndGet() >= FAILS_TO_REST) {
            restUntil = clock.instant().plusSeconds(REST_SECONDS)
            fails.set(0)
            audit.record("partner.http_resting", mapOf("partner" to partner.id, "reason" to why, "seconds" to REST_SECONDS))
        }
    }

    private fun take(maxWaitMs: Long): Boolean {
        val until = System.nanoTime() + maxWaitMs * 1_000_000
        while (!bucket.tryTake()) { if (System.nanoTime() > until || !open) return false; Thread.sleep(5) }
        return true
    }

    /**
     * Reads one delivery report post (JSON or form) with the profile's fields. Reports on the way (status words not
     * mapped) and ids that can't be ours are skipped and logged, never matched by guessing (as SMPP, S-048 and S-050).
     */
    fun readReports(contentType: String?, body: String): List<PartnerReceipt> {
        val items: List<Any?> = if (contentType?.lowercase()?.startsWith("application/x-www-form-urlencoded") == true) {
            listOf(body.split('&').filter { it.isNotEmpty() }.associate {
                URLDecoder.decode(it.substringBefore('='), Charsets.UTF_8) to URLDecoder.decode(it.substringAfter('=', ""), Charsets.UTF_8)
            })
        } else {
            val root = JsonReader(body, maxDepth = 8, maxString = 2_000, maxItems = 1_000).read()
            when (val list = profile.reportList?.let { HttpProfile.at(root, it) } ?: root) { is List<*> -> list; else -> listOf(list) }
        }
        return items.take(1_000).mapNotNull { item ->
            val raw = HttpProfile.at(item, profile.reportId)?.let { if (it is Long) it.toString() else it as? String }?.trim()
            if (raw == null || !PartnerIds.valid(raw)) { audit.record("receipt.bad_id", mapOf("partner" to partner.id)); return@mapNotNull null }
            val word = HttpProfile.at(item, profile.reportStatus)?.toString()?.uppercase()
            val state: ReportState = profile.states[word] ?: run { audit.record("receipt.interim", mapOf("partner" to partner.id)); return@mapNotNull null }
            val id = PartnerIds.fromReport(partner.idFormat, raw) ?: run { audit.record("receipt.bad_id", mapOf("partner" to partner.id)); return@mapNotNull null }
            val err = profile.reportError?.let { HttpProfile.at(item, it)?.toString()?.filter(Char::isDigit)?.take(9)?.toIntOrNull() } ?: 0
            PartnerReceipt(partner.id, id, state, err)
        }
    }

    override fun close() { open = false; http.close() }

    companion object {
        const val FAILS_TO_REST = 5
        const val REST_SECONDS = 30L
        /** A partner's HTTP refusal of one message (4xx other than login and busy). */
        const val HTTP_REFUSED = 0x413
        /** The smallest report burst a partner gets, and the most one report post can take from it. */
        const val REPORT_BURST_MIN = 50

        private fun enc(s: String) = URLEncoder.encode(s, Charsets.UTF_8)

        /** JSON with dotted names turned into nested objects ("sms.text" -> {"sms":{"text":...}}). */
        internal fun nest(fields: Map<String, String>): String {
            val root = LinkedHashMap<String, Any>()
            for ((k, v) in fields) {
                val steps = k.split('.')
                var node = root
                for (s in steps.dropLast(1)) {
                    @Suppress("UNCHECKED_CAST")
                    node = node.getOrPut(s) { LinkedHashMap<String, Any>() } as? LinkedHashMap<String, Any> ?: break
                }
                node[steps.last()] = v
            }
            fun write(v: Any): String = when (v) {
                is Map<*, *> -> v.entries.joinToString(",", "{", "}") { (k, x) -> "${jsonString(k.toString())}:${write(x!!)}" }
                else -> jsonString(v.toString())
            }
            return write(root)
        }
    }
}
