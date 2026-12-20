// Delivery reports posted to a business's own webhook (sms/design/http-api.md, step 6b). The database queues a report
// when an HTTP API message ends (trigger messaging.queue_webhook); this file checks the address, signs the body and
// posts it, and tells the database whether it landed so it can retry for 24 hours. Kept apart from the API because
// it is the gateway's only outbound call to an address a customer chose, so it carries the SSRF rules.
package com.proveandlaunch.smsgateway.http

import com.proveandlaunch.smsgateway.ops.AuditSink
import com.proveandlaunch.smsgateway.partners.AddressKind
import com.proveandlaunch.smsgateway.partners.PartnerAddress
import java.io.InputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URI
import java.time.Clock
import java.util.Base64
import java.util.HexFormat
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket

/** The rules for an address a business gives us (the app's webhookUrlProblem says the same in TypeScript). */
object WebhookUrl {
    private val V4 = Regex("^[0-9]{1,3}(\\.[0-9]{1,3}){3}$")

    /** Why [raw] can't be used as a webhook, or null. https only; a host name or public IP; port 443 or 1024 and up. */
    fun problem(raw: String, allowHttp: Boolean = false): String? {
        if (raw.length > 500) return "use an address of at most 500 characters."
        val u = runCatching { URI(raw) }.getOrNull() ?: return "use a full address starting with https://."
        if (u.scheme != "https" && !(allowHttp && u.scheme == "http")) return "use an https:// address."
        if (u.rawUserInfo != null) return "leave the user name and password out of the address."
        if (u.rawFragment != null) return "leave the # part out of the address."
        // A trailing dot names the same host ("localhost."), so it is dropped before the checks (finding S-064).
        val host = u.host?.lowercase()?.removeSurrounding("[", "]")?.trimEnd('.') ?: return "use a full address starting with https://."
        val port = if (u.port == -1) 443 else u.port
        if (!allowHttp && port != 443 && port < 1024) return "use port 443 or a port of 1024 or above."
        if (allowHttp) return null
        if (host == "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local") ||
            (!host.contains('.') && !host.contains(':'))) return "use a public address we can reach over the internet."
        // A literal address is checked now; a name is checked after it is resolved, at every post.
        if (V4.matches(host) || host.contains(':')) {
            val a = runCatching { InetAddress.getByName(host) }.getOrNull() ?: return "use a public address we can reach over the internet."
            if (PartnerAddress.kind(a) != AddressKind.PUBLIC) return "use a public address we can reach over the internet."
        }
        return null
    }
}

/** Signs a report the way businesses check it: `PL-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "t.body")>`. */
class WebhookSigner(private val key: ByteArray) {
    init { require(key.size == 32) { "SMSGW_WEBHOOK_KEY must be 32 bytes" } }

    /** The business's secret for [version], as the app shows it (modules/messaging/secrets.ts webhookSecret). */
    fun secret(tenantId: String, version: Int): String =
        "whsec_" + Base64.getUrlEncoder().withoutPadding().encodeToString(hmac(key, "sms-webhook:$tenantId:$version"))

    fun header(tenantId: String, version: Int, unixSeconds: Long, body: String): String =
        "t=$unixSeconds,v1=" + HexFormat.of().formatHex(hmac(secret(tenantId, version).toByteArray(Charsets.UTF_8), "$unixSeconds.$body"))

    private fun hmac(k: ByteArray, s: String): ByteArray =
        Mac.getInstance("HmacSHA256").apply { init(SecretKeySpec(k, "HmacSHA256")) }.doFinal(s.toByteArray(Charsets.UTF_8))
}

/** One queued report, as messaging.gw_webhooks_due hands it out. */
data class WebhookJob(val id: Long, val tenantId: String, val url: String, val body: String, val attempts: Int, val secretVersion: Int)

/** The queue of reports (Postgres in production). */
interface WebhookStore {
    /** Up to [limit] due reports, at most 2 per business, none for the businesses in [skip] (fair shares, S-059). */
    fun due(limit: Int, skip: Set<String>): List<WebhookJob>
    fun done(id: Long, ok: Boolean, error: String?)
}

/**
 * Posts one report to exactly the address that was checked: the name is resolved, every address is sorted
 * (PartnerAddress) and the socket goes to an allowed one, so a name that resolves to our own network, a metadata
 * service or a private range (DNS rebinding included) is never reached. TLS checks the certificate against the host
 * name. No redirects are followed; only the status line is read, at most 1 KB.
 */
class WebhookPoster(private val allowLocal: Boolean, private val tls: SSLContext = SSLContext.getDefault(),
                    private val connectMs: Int = 5_000, private val readMs: Int = 10_000, private val totalMs: Long = 15_000,
                    private val dnsMs: Long = 3_000) {
    // Closes a post's socket when its time is up, whatever it is doing (finding S-059): a receiver that trickles one
    // byte at a time, or a slow TLS handshake, can't hold a thread past [totalMs].
    private val watchdog = Executors.newSingleThreadScheduledExecutor(Thread.ofPlatform().name("smsgw-webhook-watchdog").daemon(true).factory())
    // Name lookups have no timeout of their own in Java, so they run here and are abandoned after [dnsMs].
    private val dns = Executors.newCachedThreadPool(Thread.ofPlatform().name("smsgw-webhook-dns-", 0).daemon(true).factory())

    /** Returns the HTTP status, or throws with a short reason. */
    fun post(url: String, body: String, headers: Map<String, String>): Int {
        WebhookUrl.problem(url, allowHttp = allowLocal)?.let { throw IllegalArgumentException("address: $it") }
        val u = URI(url)
        val host = u.host.removeSurrounding("[", "]")
        val https = u.scheme == "https"
        val port = if (u.port == -1) (if (https) 443 else 80) else u.port
        val addr = try {
            dns.submit(Callable { PartnerAddress.resolve(host, allowLocal = allowLocal, privateLink = false) }).get(dnsMs, TimeUnit.MILLISECONDS)
        } catch (e: java.util.concurrent.ExecutionException) { throw e.cause ?: e }
        catch (e: java.util.concurrent.TimeoutException) { throw java.net.SocketTimeoutException("name lookup timed out") }
        Socket().use { raw ->
            val stop = watchdog.schedule({ runCatching { raw.close() } }, totalMs, TimeUnit.MILLISECONDS)
            try {
            raw.connect(InetSocketAddress(addr, port), connectMs)
            raw.soTimeout = readMs
            val s: Socket = if (https) (tls.socketFactory.createSocket(raw, host, port, true) as SSLSocket).apply {
                sslParameters = sslParameters.apply {
                    endpointIdentificationAlgorithm = "HTTPS"
                    protocols = protocols.filter { it == "TLSv1.3" || it == "TLSv1.2" }.toTypedArray()
                    if (!host.contains(':') && !host.matches(Regex("^[0-9.]+$"))) serverNames = listOf(SNIHostName(host))
                }
                startHandshake()
            } else raw
            val path = (u.rawPath?.ifEmpty { "/" } ?: "/") + (u.rawQuery?.let { "?$it" } ?: "")
            val hostHeader = u.rawAuthority
            val bytes = body.toByteArray(Charsets.UTF_8)
            val head = buildString {
                append("POST ").append(path).append(" HTTP/1.1\r\n")
                append("Host: ").append(hostHeader).append("\r\n")
                append("Content-Type: application/json\r\n")
                append("Content-Length: ").append(bytes.size).append("\r\n")
                append("User-Agent: ProveAndLaunch-SMS-Webhooks/1\r\n")
                append("Connection: close\r\n")
                headers.forEach { (k, v) -> append(k).append(": ").append(v).append("\r\n") }
                append("\r\n")
            }
            s.getOutputStream().apply { write(head.toByteArray(Charsets.US_ASCII)); write(bytes); flush() }
            return statusOf(readLine(s.getInputStream()))
            } finally { stop.cancel(false) }
        }
    }

    /** Stops the watchdog and lookup threads. */
    fun close() { watchdog.shutdownNow(); dns.shutdownNow() }

    private fun readLine(i: InputStream): String {
        val sb = StringBuilder()
        while (sb.length < 1024) {
            val c = i.read()
            if (c == -1 || c == '\n'.code) break
            if (c != '\r'.code) sb.append(c.toChar())
        }
        return sb.toString()
    }

    private fun statusOf(line: String): Int {
        val m = Regex("^HTTP/1\\.[01] ([0-9]{3})( .*)?$").matchEntire(line) ?: throw IllegalStateException("bad answer")
        return m.groupValues[1].toInt()
    }
}

/**
 * Posts reports [threads] at a time and takes new ones as soon as a thread is free, so a slow receiver only ever
 * holds its own thread (finding S-059). A business with a report in flight gets no new ones until it finishes, and
 * the database hands out at most 2 per business at once, so one business's receiver can delay at most two threads.
 * Each post ends within the poster's hard limit (15 s), far inside the 2-minute lease.
 */
class WebhookSender(
    private val store: WebhookStore,
    private val signer: WebhookSigner,
    private val poster: WebhookPoster,
    private val audit: AuditSink,
    private val clock: Clock,
    private val threads: Int = 8,
    everyMs: Long = 250,
) : AutoCloseable {
    private val pool = Executors.newFixedThreadPool(threads, Thread.ofPlatform().name("smsgw-webhook-", 0).daemon(true).factory())
    private val timer: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor(Thread.ofPlatform().name("smsgw-webhook-timer").daemon(true).factory())
    private val free = java.util.concurrent.Semaphore(threads)
    private val busy = java.util.concurrent.ConcurrentHashMap<String, Int>()

    init { timer.scheduleWithFixedDelay({ runCatching { takeDue() }.onFailure { audit.record("webhook.poll_failed", mapOf("error" to it.javaClass.simpleName)) } }, everyMs, everyMs, TimeUnit.MILLISECONDS) }

    /** Takes as many due reports as there are free threads and starts posting them. Returns the futures (for tests). */
    fun takeDue(): List<java.util.concurrent.Future<Boolean>> {
        val n = free.availablePermits()
        if (n == 0) return emptyList()
        val jobs = store.due(n, busy.keys.toSet())
        return jobs.mapNotNull { job ->
            if (!free.tryAcquire()) { runCatching { store.done(job.id, false, "could not reach") }; return@mapNotNull null }
            busy.merge(job.tenantId, 1, Int::plus)
            pool.submit(Callable {
                try {
                    val error = attempt(job)
                    runCatching { store.done(job.id, error == null, error) }
                    error == null
                } finally {
                    busy.computeIfPresent(job.tenantId) { _, c -> if (c <= 1) null else c - 1 }
                    free.release()
                }
            })
        }
    }

    /** One round, waiting for every post (tests and shutdown). Returns how many landed. */
    fun runOnce(): Int = takeDue().count { it.get() }

    /**
     * Posts one report; null when it landed (2xx). Otherwise what the business may see: "HTTP nnn" or "could not
     * reach" only (finding S-063), so the stored error can't be used to learn our internal names or scan ports
     * from our address. The detail goes to the gateway's own audit log.
     */
    private fun attempt(job: WebhookJob): String? = try {
        val now = clock.instant().epochSecond
        val eventId = runCatching { (JsonReader(job.body).read() as Map<*, *>)["event_id"] as? String }.getOrNull() ?: job.id.toString()
        val status = poster.post(job.url, job.body, mapOf(
            "PL-Signature" to signer.header(job.tenantId, job.secretVersion, now, job.body),
            // Also inside the signed body; the same on every retry, so the business can drop a report it already has.
            "PL-Event-Id" to eventId,
        ))
        if (status in 200..299) null else "HTTP $status"
    } catch (e: Exception) {
        val why = when {
            e is java.net.SocketTimeoutException -> "timed out"
            e is javax.net.ssl.SSLException -> "TLS failed"
            e.message?.let { it.startsWith("address") || it == "partner address not allowed" } == true -> "address not allowed"
            else -> e.javaClass.simpleName
        }
        audit.record("webhook.failed", mapOf("delivery" to job.id, "tenant" to job.tenantId, "why" to why))
        "could not reach"
    }

    override fun close() {
        timer.shutdownNow()
        pool.shutdownNow()
        poster.close()
    }
}
