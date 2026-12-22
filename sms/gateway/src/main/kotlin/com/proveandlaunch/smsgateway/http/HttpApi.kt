// The HTTP API for businesses that don't use SMPP (sms/design/http-api.md). Same rules, prices and statuses as SMPP:
// every message goes through the gateway's one AcceptPipeline. Runs in the gateway process on its own port, behind
// TLS in production. The JDK's built-in server is enough for JSON over HTTPS, so no web framework is added.
package com.proveandlaunch.smsgateway.http

import com.proveandlaunch.smsgateway.AccountStore
import com.proveandlaunch.smsgateway.MessageClass
import com.proveandlaunch.smsgateway.SmppStatus
import com.proveandlaunch.smsgateway.accept.AcceptPipeline
import com.proveandlaunch.smsgateway.accept.AcceptResult
import com.proveandlaunch.smsgateway.accept.SubmitRequest
import com.proveandlaunch.smsgateway.auth.BindGuard
import com.proveandlaunch.smsgateway.auth.PasswordHasher
import com.proveandlaunch.smsgateway.auth.SigninGuard
import com.proveandlaunch.smsgateway.billing.PriceBook
import com.proveandlaunch.smsgateway.db.jsonString
import com.proveandlaunch.smsgateway.ops.AuditSink
import com.proveandlaunch.smsgateway.policy.DndRegistry
import com.proveandlaunch.smsgateway.policy.TokenBucket
import com.proveandlaunch.smsgateway.smpp.addressKey
import com.proveandlaunch.smsgateway.text.Countries
import com.proveandlaunch.smsgateway.text.Msisdn
import com.proveandlaunch.smsgateway.text.NigeriaNetworks
import com.proveandlaunch.smsgateway.text.SmsText
import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import com.sun.net.httpserver.HttpsConfigurator
import com.sun.net.httpserver.HttpsParameters
import com.sun.net.httpserver.HttpsServer
import java.io.ByteArrayOutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.URLDecoder
import java.security.MessageDigest
import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.time.OffsetDateTime
import java.util.HexFormat
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Semaphore
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext

/** Settings for the API port. [threads] requests run at once; more wait in a short queue, beyond that 503. */
data class HttpApiConfig(
    val host: String = "0.0.0.0",
    val port: Int = 8443,
    val tls: SSLContext? = null,
    val threads: Int = 32,
    val maxBodyBytes: Int = 512 * 1024,
    val maxNumbers: Int = 1_000,
    val maxFailures: Int = 10,
    val lockout: Duration = Duration.ofMinutes(15),
    /** The longest one send may spend accepting numbers; later numbers are refused as temporary (finding S-053). */
    val sendTimeLimit: Duration = Duration.ofSeconds(60),
)

class HttpApi(
    private val config: HttpApiConfig,
    private val keys: ApiKeyStore,
    private val pipeline: AcceptPipeline,
    private val prices: PriceBook,
    private val dnd: DndRegistry,
    private val reads: ApiReads,
    private val idem: IdempotencyStore,
    private val audit: AuditSink,
    private val clock: Clock,
    private val defaultCountry: String = "234",
    /** People's SMS sign-ins (migration 0106), for HTTP Basic. Null only in tests that cover old keys alone. */
    private val signins: AccountStore? = null,
    /** Delivery reports from HTTP-only partners (migration 0107); null when no partners are loaded. */
    private val partnerReports: com.proveandlaunch.smsgateway.partners.PartnerReportIntake? = null,
) : AutoCloseable {
    private val server: HttpServer = if (config.tls != null) HttpsServer.create(InetSocketAddress(InetAddress.getByName(config.host), config.port), 200).apply {
        httpsConfigurator = object : HttpsConfigurator(config.tls) {
            override fun configure(p: HttpsParameters) {
                val ssl = sslContext.defaultSSLParameters
                ssl.protocols = ssl.protocols.filter { it == "TLSv1.3" || it == "TLSv1.2" }.toTypedArray()
                p.setSSLParameters(ssl)
            }
        }
    } else HttpServer.create(InetSocketAddress(InetAddress.getByName(config.host), config.port), 200)
    // Requests in progress. Over the cap the answer is 503 at once instead of a growing queue (guidelines: every queue
    // has a cap).
    private val inFlight = Semaphore(config.threads + 64)
    private val executor = ThreadPoolExecutor(config.threads, config.threads, 30, TimeUnit.SECONDS, ArrayBlockingQueue(64),
        Thread.ofPlatform().name("smsgw-http-", 0).daemon(true).factory(), ThreadPoolExecutor.AbortPolicy())
    // Old bearer keys: per address only. Person sign-ins: per address, per address+username, and per username from
    // untrusted addresses, so strangers can't lock a real client out and a lockout doesn't confirm a name (S-339).
    private val guard = BindGuard(config.maxFailures, config.lockout, clock)
    private val signinGuard = SigninGuard(config.maxFailures, config.lockout, clock)
    // Partner reports have their own guard and slots (S-346): guessing report addresses locks out only that address
    // on this route, and a flood of reports can't take the request slots customers send with.
    private val reportGuard = SigninGuard(config.maxFailures, config.lockout, clock)
    private val reportSlots = Semaphore(8)
    // Two limits per key (finding S-057): requests a second, and numbers a second with room for one full request, so
    // a request with up to maxNumbers numbers can pass while the long-run rate stays the key's tps.
    private val requestBuckets = ConcurrentHashMap<String, TokenBucket>()
    private val numberBuckets = ConcurrentHashMap<String, TokenBucket>()
    // When each address last had a failed sign-in written to the audit log: at most one line a minute each (S-056).
    private val lastFailLogged = ConcurrentHashMap<String, Instant>()
    // Sign-ins whose password was right in the last minute, so a busy client costs one Argon2id check a minute rather
    // than one a request (Argon2 is slow on purpose). Keyed by an HMAC with a key made at start and never stored, over
    // the sign-in, the full stored hash and the password, so a memory dump holds nothing an 8-character password can be
    // cracked from offline (S-342), and a changed password misses at once. Every batch is checked again in the database.
    private val cacheKey = javax.crypto.spec.SecretKeySpec(ByteArray(32).also { java.security.SecureRandom().nextBytes(it) }, "HmacSHA256")
    private val goodSignins = ConcurrentHashMap<String, Instant>()

    /** The port actually listened on. */
    val port: Int get() = server.address.port

    fun start(): HttpApi {
        server.executor = executor
        server.createContext("/") { ex -> handle(ex) }
        server.start()
        audit.record("http.started", mapOf("port" to port, "tls" to (config.tls != null)))
        return this
    }

    override fun close() {
        server.stop(1)
        executor.shutdownNow()
    }

    private fun handle(ex: HttpExchange) {
        if (!inFlight.tryAcquire()) return try { send(ex, 503, error("busy", "The service is busy. Try again in a moment.")) } finally { ex.close() }
        try {
            route(ex)
        } catch (e: Exception) {
            audit.record("http.error", mapOf("error" to e.javaClass.simpleName))
            runCatching { send(ex, 500, error("internal", "Something went wrong on our side. Before you retry, check GET /v1/messages for your reference; if you sent an Idempotency-Key, retrying with it never sends twice.")) }
        } finally {
            inFlight.release()
            ex.close()
        }
    }

    private fun route(ex: HttpExchange) {
        val path = ex.requestURI.rawPath
        val method = ex.requestMethod
        val ip = ex.remoteAddress.address
        // A partner's delivery report: its own secret address, no customer sign-in (PartnerReports).
        PARTNER_REPORT.matchEntire(path)?.let { m -> return partnerReport(ex, method, m.groupValues[1], m.groupValues[2]) }
        val known = path == "/v1/messages" || path == "/v1/messages/estimate" || path == "/v1/balance" || path.matches(MESSAGE_PATH)
        if (!known) return send(ex, 404, error("not_found", "No such endpoint."))
        // Credentials never go in a web address (they end up in logs and browser history): refused before anything
        // is looked up, and the client is told to change the password.
        if (credentialsInUrl(ex.requestURI.rawQuery)) {
            audit.record("http.credentials_in_url", mapOf("ip" to addressKey(ip)))
            return send(ex, 400, error("credentials_in_url", "Never put your username or password in the web address: send them only in the Authorization header (HTTP Basic). Change your SMS password if it was ever sent in an address."))
        }

        val key = authenticate(ex, ip) ?: return
        reads.keyUsedSafely(key)
        when {
            path == "/v1/messages" && method == "POST" -> withIdempotency(ex, key) { body -> sendMessages(key, body) }
            path == "/v1/messages" && method == "GET" -> list(ex, key)
            path == "/v1/messages/estimate" && method == "POST" -> readJson(ex)?.let { estimate(ex, key, it) }
            path == "/v1/balance" && method == "GET" -> balance(ex, key)
            path.matches(MESSAGE_PATH) && method == "GET" -> one(ex, key, path.substringAfterLast('/'))
            else -> send(ex, 405, error("method_not_allowed", "That method isn't allowed here."))
        }
    }

    /**
     * Signs the caller in: `Authorization: Basic` with a person's SMS username and password (migration 0106), or an
     * old `Bearer` key still switched on by hand. A wrong username and a wrong password get the same answer, and an
     * unknown username still costs an Argon2id check, so nobody can learn which usernames exist. Too many failures
     * from one address, or for one username, lock it out for a while. Only after a right password is the caller told
     * that their sign-in is switched off.
     */
    private fun authenticate(ex: HttpExchange, ip: InetAddress): ApiKey? {
        // Counted per address, and per /64 for IPv6 (as the SMPP side), so one machine can't rotate through its range (S-056).
        val ipKey = addressKey(ip)
        val header = ex.requestHeaders.getFirst("Authorization") ?: ""
        val basic = if (header.startsWith("Basic ", ignoreCase = true)) basicCredentials(header.substring(6).trim()) else null
        if (basic != null && signins != null) {
            val username = basic.first.lowercase()
            if (signinGuard.isLocked(ipKey, username)) { send(ex, 429, error("locked", "Too many failed attempts. Try again later."), retryAfter = 60); return null }
            return signIn(ex, ip, ipKey, username, basic.second)
        }
        if (guard.isLocked(ipKey, "http")) { send(ex, 429, error("locked", "Too many failed attempts. Try again later."), retryAfter = 60); return null }
        val parts = if (header.startsWith("Bearer ")) KEY.matchEntire(header.removePrefix("Bearer ").trim())?.groupValues else null
        val key = parts?.let { keys.findByPrefix(it[2]) }
        val good = key != null && parts != null &&
            MessageDigest.isEqual(sha256Hex(parts[3]).toByteArray(), key.secretHash.toByteArray()) &&
            (parts[1] == "test") == key.account.test && key.account.active
        if (!good || key == null) {
            // Counted per address only: one shared counter would let anyone lock every customer out.
            guard.recordFailure(ipKey, "http", countForLogin = false)
            authFailed(ex, ipKey, mapOf("prefix" to (parts?.get(2) ?: "")))
            return null
        }
        if (key.allowed != null && !key.allowed.allows(ip)) {
            audit.record("http.ip_refused", mapOf("ip" to ipKey, "key" to key.account.id))
            send(ex, 403, error("ip_not_allowed", "Sending isn't allowed from this address. Send from an allowed address, or ask your owner to add this one."))
            return null
        }
        guard.recordSuccess(ipKey, "http")
        return key
    }

    /** HTTP Basic with a person's SMS username and password (migration 0106). */
    private fun signIn(ex: HttpExchange, ip: InetAddress, ipKey: String, username: String, password: String): ApiKey? {
        val account = if (username.matches(USERNAME_FORMAT)) signins!!.findBySystemId(username) else null
        val cacheKey = account?.let { hmacHex("${it.id}\u0000${it.passwordHash}\u0000$password") }
        val now = clock.instant()
        val cached = cacheKey != null && goodSignins[cacheKey]?.plusSeconds(60)?.isAfter(now) == true
        val passwordOk = cached || (if (account == null) PasswordHasher.verifyDummy(password) else PasswordHasher.verify(account.passwordHash, password))
        if (account == null || !passwordOk) {
            // Every well-formed username counts alike, existing or not, so a 429 never confirms a name; the guard keeps
            // addresses that signed in lately working whatever strangers try (S-339).
            signinGuard.recordFailure(ipKey, if (username.matches(USERNAME_FORMAT)) username else null)
            authFailed(ex, ipKey, if (account != null) mapOf("signin" to account.id) else emptyMap())
            return null
        }
        if (!cached) {
            if (goodSignins.size > 50_000) goodSignins.clear()
            goodSignins[cacheKey!!] = now
        }
        if (!account.active || !account.apiOn) {
            audit.record("http.signin_off", mapOf("ip" to ipKey, "signin" to account.id))
            send(ex, 403, error("sms_password_off", "Your SMS sign-in is switched off, or SMS isn't on for your business. Ask your owner to turn it back on or set you a new password."))
            return null
        }
        if (!account.anyAddress && !account.allowedIps.allows(ip)) {
            audit.record("http.ip_refused", mapOf("ip" to ipKey, "signin" to account.id))
            send(ex, 403, error("ip_not_allowed", "Sending isn't allowed from this address. Send from an allowed address, or ask your owner to add this one."))
            return null
        }
        signinGuard.recordSuccess(ipKey, username)
        return ApiKey(account.copy(door = "http", test = false), prefix = "", secretHash = "", allowed = null)
    }

    /** HMAC-SHA256 with this process's random key: the sign-in cache's key (S-342). */
    private fun hmacHex(s: String): String = javax.crypto.Mac.getInstance("HmacSHA256").run {
        init(cacheKey); HexFormat.of().formatHex(doFinal(s.toByteArray(Charsets.UTF_8)))
    }

    /** Records a failed sign-in (audit at most once a minute per address, S-056) and answers 401. */
    private fun authFailed(ex: HttpExchange, ipKey: String, detail: Map<String, Any?>) {
        val now = clock.instant()
        if (lastFailLogged[ipKey]?.plusSeconds(60)?.isAfter(now) != true) {
            if (lastFailLogged.size > 10_000) lastFailLogged.clear()
            lastFailLogged[ipKey] = now
            audit.record("http.auth_failed", mapOf("ip" to ipKey) + detail)
        }
        send(ex, 401, error("unauthorized", "Sign in with your SMS username and SMS password: Authorization: Basic <base64 of username:password>."))
    }

    /** The key's request limit: one place per request (sends, reads and estimates alike). */
    private fun allow(key: ApiKey): Boolean =
        requestBuckets.computeIfAbsent(key.account.id) { TokenBucket(key.account.tps, key.account.burst, clock) }.tryTake(1)

    /** The key's number limit: one place per number in a send, refilled at the key's tps. */
    private fun allowNumbers(key: ApiKey, n: Int): Boolean =
        numberBuckets.computeIfAbsent(key.account.id) { TokenBucket(key.account.tps, maxOf(key.account.burst, config.maxNumbers), clock) }.tryTake(n)

    /**
     * Runs a send once per Idempotency-Key (24 hours): a repeat with the same body gets the first answer and sends
     * nothing again; the same key with a different body is refused. Without the header the request simply runs.
     */
    private fun withIdempotency(ex: HttpExchange, key: ApiKey, run: (Map<String, Any?>) -> Pair<Int, String>) {
        val raw = readBody(ex) ?: return
        val idemKey = ex.requestHeaders.getFirst("Idempotency-Key")?.trim()
        if (idemKey != null && !IDEM.matches(idemKey)) return send(ex, 400, error("bad_idempotency_key", "Idempotency-Key must be 1 to 100 letters, digits, dashes, dots, colons or underscores."))
        val body = parse(ex, raw) ?: return
        if (idemKey == null) { val (s, b) = run(body); return send(ex, s, b) }
        val hash = sha256Hex("POST /v1/messages\n$raw")
        when (val st = idem.begin(key.account.id, idemKey, hash)) {
            is IdemStart.Done -> return send(ex, st.status, st.body, replay = true)
            IdemStart.Clash -> return send(ex, 409, error("idempotency_clash", "This Idempotency-Key was used for a different request."))
            IdemStart.Pending -> return send(ex, 409, error("idempotency_pending", "A request with this Idempotency-Key is still running. Try again shortly."), retryAfter = 2)
            IdemStart.New -> {}
        }
        // run() catches each number's own failure, so an exception here means nothing was accepted: the key is freed
        // so the client's retry runs again.
        val (status, out) = try { run(body) } catch (e: Exception) {
            runCatching { idem.finish(key.account.id, idemKey, null, null) }
            throw e
        }
        // A refusal before anything was accepted (no 2xx) frees the key too, so a corrected retry can run. Once anything
        // was accepted the answer must be saved; if saving keeps failing the key stays pending (never re-run, S-053)
        // and the client still gets the real answer below, not a 500 that would invite a resend.
        val free = status >= 500 || status == 429
        for (attempt in 1..3) {
            val saved = runCatching { idem.finish(key.account.id, idemKey, if (free) null else status, if (free) null else out) }.isSuccess
            if (saved) break
            if (attempt == 3) audit.record("http.idem_unsaved", mapOf("key" to key.account.id))
            else Thread.sleep(100L * attempt)
        }
        send(ex, status, out)
    }

    /** POST /v1/messages: one text to up to [HttpApiConfig.maxNumbers] numbers, each accepted or refused on its own. */
    private fun sendMessages(key: ApiKey, body: Map<String, Any?>): Pair<Int, String> {
        val req = SendBody.read(body, config.maxNumbers) ?: return 400 to error("bad_request", SendBody.lastError.get())
        if (!allow(key) || !allowNumbers(key, req.to.size)) return 429 to error("too_fast", "Too many messages per second for this key. Slow down and retry.")
        val message = SmsText.fromString(req.text)
        // A hard time limit for the whole request (S-053): numbers not reached in time are refused as temporary, so the
        // answer always says exactly which numbers were accepted and a slow request can't overlap its own retry.
        val deadline = System.nanoTime() + config.sendTimeLimit.toNanos()
        val results = req.to.map { to ->
            val r = if (System.nanoTime() > deadline) AcceptResult.Rejected(SmppStatus.ESME_RSYSERR, "Not attempted in time. Send this number again.")
                else try {
                    pipeline.accept(key.account, SubmitRequest(req.from, to, req.cls, message, wantsReceipt = false,
                        sendAt = req.sendAt, validity = req.validity, customerRef = req.reference, reportUrl = req.reportUrl))
                } catch (e: Exception) {
                    // One number's failure (a database blip) must not lose the answer for the numbers already accepted.
                    runCatching { audit.record("http.accept_error", mapOf("error" to e.javaClass.simpleName)) }
                    AcceptResult.Rejected(SmppStatus.ESME_RSYSERR, "Not sent because of a problem on our side. Send this number again.")
                }
            when (r) {
                is AcceptResult.Accepted -> linkedMapOf<String, Any?>("to" to to, "id" to (if (r.test) null else r.messageId),
                    "status" to when { r.test -> "test"; r.skipped != null -> "rejected"; r.held -> "held"; r.releaseAt.isAfter(clock.instant()) -> "scheduled"; else -> "queued" },
                    "parts" to message.parts, "price" to credits(r.charged.amountMinor), "send_at" to r.releaseAt.toString()).also { m ->
                    // A number that never receives texts (migration 0094): accepted with an id, not sent. The same code
                    // as the message's status and webhook, so the customer reconciles it like any other rejection.
                    if (r.skipped != null) m["error_code"] = "skipped:${r.skipped}"
                }
                is AcceptResult.Rejected -> linkedMapOf("to" to to, "error" to linkedMapOf("code" to codeOf(r.status, r.reason), "message" to r.reason))
            }
        }
        val accepted = results.count { it["error"] == null }
        runCatching { audit.record("http.send", mapOf("key" to key.account.id, "numbers" to req.to.size, "accepted" to accepted, "test" to key.account.test)) }
        val status = if (accepted > 0) 202 else httpStatusOf(results.first()["error"].let { (it as Map<*, *>)["code"] as String })
        return status to json(linkedMapOf("accepted" to accepted, "refused" to results.size - accepted, "test" to key.account.test, "messages" to results))
    }

    /** POST /v1/messages/estimate: parts, numbers per network and cost, without sending or charging anything. */
    private fun estimate(ex: HttpExchange, key: ApiKey, body: Map<String, Any?>) {
        val req = SendBody.read(body, config.maxNumbers) ?: return send(ex, 400, error("bad_request", SendBody.lastError.get()))
        if (!allow(key)) return send(ex, 429, error("too_fast", "Too many requests for this key. Slow down and retry."), retryAfter = 1)
        val cls = MessageClass.fromServiceType(req.cls, MessageClass.TRANSACTIONAL)
            ?: return send(ex, 400, error("bad_request", "class must be otp, transactional or marketing."))
        val parts = SmsText.fromString(req.text).parts
        data class Row(var numbers: Int = 0, var cost: Long = 0)
        val byNetwork = sortedMapOf<String, Row>()
        var invalid = 0; var dndSkipped = 0; var noPrice = 0
        for (to in req.to) {
            val msisdn = Msisdn.normalise(to, defaultCountry)
            val country = msisdn?.let { Countries.of(it) }
            if (msisdn == null || country == null) { invalid++; continue }
            if (cls == MessageClass.MARKETING && dnd.isDnd(msisdn)) { dndSkipped++; continue }
            val network = if (country.iso == "NG") NigeriaNetworks.of(msisdn) else null
            val price = prices.pricePerPart(key.account.tenantId, country.iso, network, cls, key.account.currency)
            if (price == null) { noPrice++; continue }
            val row = byNetwork.getOrPut("${country.iso}:${network?.name?.lowercase() ?: "other"}") { Row() }
            row.numbers++; row.cost += Math.multiplyExact(price, parts.toLong())
        }
        // A person's own limits (migration 0106): whether their allowance and the owner's rules let this send go.
        val total = byNetwork.values.sumOf { it.cost }
        // A failed check answers "don't know" (can_send null, refusal temporary), never "yes" (S-344).
        val refusal = if (key.prefix.isEmpty()) runCatching { reads.maySpend(key.account.id, total) }.getOrElse { "temporary" } else null
        send(ex, 200, json(linkedMapOf(
            "parts" to parts,
            "can_send" to (if (refusal == "temporary") null else refusal == null),
            "refusal" to refusal?.let { linkedMapOf("code" to it, "number" to numberOf(it), "message" to refusalText(it)) },
            "networks" to byNetwork.map { (k, v) -> linkedMapOf("country" to k.substringBefore(':'), "network" to k.substringAfter(':'), "numbers" to v.numbers, "cost" to credits(v.cost)) },
            "total" to credits(total),
            "skipped" to linkedMapOf("invalid_number" to invalid, "dnd" to dndSkipped, "no_price" to noPrice),
        )))
    }

    /** GET /v1/messages/{id}: one of this business's messages. Someone else's id looks the same as a missing one. */
    private fun one(ex: HttpExchange, key: ApiKey, ref: String) {
        if (!allow(key)) return send(ex, 429, error("too_fast", "Too many requests for this key. Slow down and retry."), retryAfter = 1)
        val m = reads.message(key.account.id, ref) ?: return send(ex, 404, error("not_found", "No message with that id."))
        send(ex, 200, json(view(m)))
    }

    /** GET /v1/messages?since=&status=&after=&limit=: newest first, up to 100 a page; `next` is the after= for the next page. */
    private fun list(ex: HttpExchange, key: ApiKey) {
        if (!allow(key)) return send(ex, 429, error("too_fast", "Too many requests for this key. Slow down and retry."), retryAfter = 1)
        val q = query(ex.requestURI.rawQuery)
        val since = q["since"]?.let { runCatching { OffsetDateTime.parse(it).toInstant() }.getOrNull() ?: return send(ex, 400, error("bad_request", "since must be a date and time like 2026-12-20T09:00:00+01:00.")) }
        val status = q["status"]?.also { if (it !in STATUSES) return send(ex, 400, error("bad_request", "status must be one of ${STATUSES.joinToString(", ")}.")) }
        val after = q["after"]?.also { if (!it.matches(REF)) return send(ex, 400, error("bad_request", "after must be a message id from the previous page.")) }
        val limit = q["limit"]?.let { it.toIntOrNull()?.takeIf { n -> n in 1..100 } ?: return send(ex, 400, error("bad_request", "limit must be 1 to 100.")) } ?: 50
        val rows = reads.messages(key.account.id, since, status, after, limit)
        send(ex, 200, json(linkedMapOf("messages" to rows.map(::view), "next" to (if (rows.size == limit) rows.last().ref else null))))
    }

    /** GET /v1/balance: credits the business can spend on SMS now. */
    private fun balance(ex: HttpExchange, key: ApiKey) {
        if (!allow(key)) return send(ex, 429, error("too_fast", "Too many requests for this key. Slow down and retry."), retryAfter = 1)
        val ucr = reads.balanceUcr(key.account.id) ?: return send(ex, 401, error("unauthorized", "Sign in with an active SMS username and SMS password."))
        send(ex, 200, json(linkedMapOf("credits" to credits(ucr))))
    }

    private fun view(m: ApiMessage) = linkedMapOf<String, Any?>(
        "id" to m.ref, "status" to m.status, "class" to m.messageClass, "from" to m.sender, "to" to m.msisdn.toString(), "parts" to m.parts,
        "price" to credits(m.priceUcr), "error_code" to m.errorCode, "error_meaning" to m.errorMeaning, "reference" to m.customerRef, "accepted_at" to m.acceptedAt.toString(),
        "send_at" to m.releaseAt.toString(), "submitted_at" to m.submittedAt?.toString(), "done_at" to m.doneAt?.toString(),
    )

    // ---------- reading requests ----------

    /**
     * POST /v1/partner-reports/{partner}/{secret}: a report from an HTTP-only partner. Answers only a status and an
     * empty JSON object, so a wrong address learns nothing; bodies over 256 KB are refused unread.
     */
    private fun partnerReport(ex: HttpExchange, method: String, partnerId: String, token: String) {
        val intake = partnerReports ?: return send(ex, 404, "{}")
        if (method != "POST") return send(ex, 405, "{}")
        val ipKey = addressKey(ex.remoteAddress.address)
        if (reportGuard.isLocked(ipKey, REPORT_GUARD_NAME)) return send(ex, 429, "{}", retryAfter = 60)
        // The address is checked before the body is read (S-346), so a wrong one costs us no reading.
        if (!intake.knows(partnerId, token)) {
            reportGuard.recordFailure(ipKey, null)
            ex.responseHeaders.set("Connection", "close")
            return send(ex, 404, "{}")
        }
        val declared = ex.requestHeaders.getFirst("Content-Length")?.toLongOrNull()
        if (declared != null && declared > PARTNER_REPORT_MAX) { ex.responseHeaders.set("Connection", "close"); return send(ex, 413, "{}") }
        if (!reportSlots.tryAcquire()) return send(ex, 429, "{}", retryAfter = 5)
        try {
            val out = ByteArrayOutputStream()
            val buf = ByteArray(8192)
            ex.requestBody.use { input ->
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    out.write(buf, 0, n)
                    if (out.size() > PARTNER_REPORT_MAX) return send(ex, 413, "{}")
                }
            }
            val status = intake.accept(partnerId, token, ex.requestHeaders.getFirst("Content-Type"), out.toString(Charsets.UTF_8))
            send(ex, status, "{}")
        } finally { reportSlots.release() }
    }

    /** The body as text, refused when larger than the cap (checked before and while reading, never trusted). */
    private fun readBody(ex: HttpExchange): String? {
        val type = ex.requestHeaders.getFirst("Content-Type")?.substringBefore(';')?.trim()?.lowercase()
        if (type != "application/json") { send(ex, 415, error("unsupported_media_type", "Send JSON with Content-Type: application/json.")); return null }
        val declared = ex.requestHeaders.getFirst("Content-Length")?.toLongOrNull()
        if (declared != null && declared > config.maxBodyBytes) {
            // Not read at all: the connection is closed after the answer, so the rest of the upload goes nowhere.
            ex.responseHeaders.set("Connection", "close")
            send(ex, 413, error("too_large", "The request is too large.")); return null
        }
        val out = ByteArrayOutputStream()
        val buf = ByteArray(8192)
        ex.requestBody.use { input ->
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                out.write(buf, 0, n)
                if (out.size() > config.maxBodyBytes) { send(ex, 413, error("too_large", "The request is too large.")); return null }
            }
        }
        val bytes = out.toByteArray()
        // Strict UTF-8: a broken byte sequence is refused rather than turned into replacement characters.
        return try {
            Charsets.UTF_8.newDecoder().decode(java.nio.ByteBuffer.wrap(bytes)).toString()
        } catch (e: java.nio.charset.CharacterCodingException) { send(ex, 400, error("bad_request", "The body isn't valid UTF-8.")); null }
    }

    private fun readJson(ex: HttpExchange): Map<String, Any?>? = readBody(ex)?.let { parse(ex, it) }

    private fun parse(ex: HttpExchange, raw: String): Map<String, Any?>? {
        val v = try { JsonReader(raw, maxItems = config.maxNumbers).read() } catch (e: JsonError) {
            send(ex, 400, error("bad_json", "The body isn't valid JSON: ${e.message}.")); return null
        }
        @Suppress("UNCHECKED_CAST")
        return (v as? Map<String, Any?>) ?: run { send(ex, 400, error("bad_json", "The body must be a JSON object.")); null }
    }

    private fun query(raw: String?): Map<String, String> {
        if (raw.isNullOrEmpty()) return emptyMap()
        if (raw.length > 2_000) return emptyMap()
        return raw.split('&').mapNotNull { p ->
            val k = p.substringBefore('=')
            val v = p.substringAfter('=', "")
            runCatching { URLDecoder.decode(k, Charsets.UTF_8) to URLDecoder.decode(v, Charsets.UTF_8) }.getOrNull()
        }.toMap()
    }

    // ---------- writing answers ----------

    private fun send(ex: HttpExchange, status: Int, body: String, retryAfter: Int? = null, replay: Boolean = false) {
        val bytes = body.toByteArray(Charsets.UTF_8)
        ex.responseHeaders.apply {
            set("Content-Type", "application/json; charset=utf-8")
            set("Cache-Control", "no-store")
            set("X-Content-Type-Options", "nosniff")
            if (retryAfter != null) set("Retry-After", retryAfter.toString())
            if (replay) set("Idempotent-Replayed", "true")
        }
        ex.sendResponseHeaders(status, bytes.size.toLong())
        ex.responseBody.use { it.write(bytes) }
    }

    private fun ApiReads.keyUsedSafely(key: ApiKey) { runCatching { keyUsed(key.account.id) } }

    companion object {
        private val KEY = Regex("^pl_(live|test)_([a-z0-9]{10})_([A-Za-z0-9_-]{43})$")
        private val IDEM = Regex("^[A-Za-z0-9._:-]{1,100}$")
        private val REF = Regex("^[0-9a-f]{16}$")
        private val MESSAGE_PATH = Regex("^/v1/messages/[0-9a-f]{16}$")
        /** The name partner-report guessing is counted under in its own guard (never a customer's username). */
        private const val REPORT_GUARD_NAME = "partner-report"
        private val PARTNER_REPORT = Regex("^/v1/partner-reports/([0-9a-f-]{36})/([A-Za-z0-9_-]{43})$")
        private const val PARTNER_REPORT_MAX = 256 * 1024
        private val STATUSES = setOf("held", "scheduled", "queued", "submitting", "submitted", "delivered", "failed", "expired", "rejected", "unknown", "cancelled")

        fun sha256Hex(s: String): String = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(s.toByteArray(Charsets.UTF_8)))

        /** Micro-credits as a decimal string with six places, so no floating point touches money. */
        fun credits(ucr: Long): String {
            val sign = if (ucr < 0) "-" else ""
            val a = Math.abs(ucr)
            return "$sign${a / 1_000_000}.${(a % 1_000_000).toString().padStart(6, '0')}"
        }

        fun error(code: String, message: String) = json(linkedMapOf("error" to linkedMapOf("code" to code, "number" to numberOf(code), "message" to message)))

        /**
         * The stable number beside each word code (owner, 21 Dec 2026), from sms/api/codes.json, which the build copies
         * into the gateway (api-codes.json) so the public reference and our answers can't drift. Null when that file
         * isn't in the build or doesn't list the code.
         */
        fun numberOf(code: String): Int? = CODE_NUMBERS[code]

        private val CODE_NUMBERS: Map<String, Int> by lazy {
            val raw = HttpApi::class.java.getResourceAsStream("/api-codes.json")?.use { it.readBytes().toString(Charsets.UTF_8) } ?: return@lazy emptyMap()
            Regex("""\{[^{}]*?"number"\s*:\s*(\d+)\s*,\s*"code"\s*:\s*"([a-z_]+)"""").findAll(raw).associate { it.groupValues[2] to it.groupValues[1].toInt() }
        }

        /** Plain words for a refusal the estimate reports before anything is sent. */
        fun refusalText(code: String): String = when (code) {
            "allowance_used" -> "Your SMS allowance doesn't cover this send. Ask your owner to raise it, or wait for it to renew."
            "temporary" -> "We couldn't check your allowance just now. Try the estimate again in a moment."
            else -> "Your owner's rules don't allow this send. Ask your owner to check your SMS sign-in."
        }

        /** Query parameters that look like credentials: refused, because web addresses end up in logs (S-221 follow-up). */
        private val SECRET_PARAMS = setOf("username", "user", "password", "pass", "pwd", "api_key", "apikey", "key", "token", "secret")
        fun credentialsInUrl(rawQuery: String?): Boolean = rawQuery?.split('&')?.any { p ->
            URLDecoder.decode(p.substringBefore('='), Charsets.UTF_8).lowercase() in SECRET_PARAMS } == true

        private val USERNAME_FORMAT = Regex("^[a-z0-9][a-z0-9._-]{3,14}$")

        /** Username and password from HTTP Basic, or null when it isn't valid base64 of "username:password". */
        fun basicCredentials(b64: String): Pair<String, String>? {
            val text = try { java.util.Base64.getDecoder().decode(b64).toString(Charsets.UTF_8) } catch (e: IllegalArgumentException) { return null }
            val i = text.indexOf(':')
            if (i <= 0 || text.length > 200) return null
            return text.substring(0, i) to text.substring(i + 1)
        }

        /**
         * The word for a refusal, the same meanings as the SMPP statuses (sms/gateway/README.md). Reasons are our own
         * fixed texts, never the customer's input.
         */
        fun codeOf(status: Int, reason: String): String = when (status) {
            SmppStatus.VENDOR_DND -> "dnd"
            SmppStatus.VENDOR_BLOCKED_CONTENT -> "blocked_content"
            SmppStatus.VENDOR_NO_CREDIT -> "no_credit"
            SmppStatus.VENDOR_ALLOWANCE_USED -> "allowance_used"
            SmppStatus.VENDOR_NOT_ALLOWED_BY_OWNER -> "not_allowed_by_owner"
            SmppStatus.ESME_RINVSRCADR -> "sender_not_registered"
            SmppStatus.ESME_RINVDSTADR -> when (reason) {
                com.proveandlaunch.smsgateway.db.PgMessageStore.REASON_SENDER_NOT_TRANSACTIONAL -> "sender_not_transactional"
                com.proveandlaunch.smsgateway.db.PgMessageStore.REASON_SENDER_NOT_ON_ROUTE -> "sender_not_allowed_here"
                else -> when {
                reason.startsWith("no price") -> "no_price"
                reason.contains("country") -> "country_not_allowed"
                else -> "invalid_number"
            } }
            SmppStatus.ESME_RINVMSGLEN -> if (reason.startsWith("empty")) "empty_text" else "too_long"
            SmppStatus.ESME_RINVSERTYP -> "class_not_allowed"
            SmppStatus.ESME_RINVSCHED -> "bad_send_at"
            SmppStatus.ESME_RMSGQFUL -> "queue_full"
            SmppStatus.ESME_RTHROTTLED -> "too_fast"
            SmppStatus.ESME_RBINDFAIL -> "key_inactive"
            else -> "temporary"
        }

        /** The request's status when every number was refused for the same kind of reason. */
        fun httpStatusOf(code: String): Int = when (code) {
            "no_credit" -> 402
            "class_not_allowed", "key_inactive", "allowance_used", "not_allowed_by_owner" -> 403
            "too_fast" -> 429
            "queue_full", "temporary" -> 503
            else -> 400
        }

        /** Writes maps, lists, strings, numbers, booleans and null as JSON; strings are escaped (RFC 8259). */
        fun json(v: Any?): String = when (v) {
            null -> "null"
            is String -> jsonString(v)
            is Boolean, is Int, is Long -> v.toString()
            is Map<*, *> -> v.entries.joinToString(",", "{", "}") { (k, x) -> "${jsonString(k.toString())}:${json(x)}" }
            is List<*> -> v.joinToString(",", "[", "]") { json(it) }
            else -> jsonString(v.toString())
        }
    }
}

/** A send or estimate request, checked field by field. Unknown fields are refused so a typo is never ignored. */
internal data class SendBody(
    val from: String, val to: List<String>, val text: String, val cls: String, val sendAt: Instant?, val validity: Duration?, val reference: String?,
    val reportUrl: String? = null,
) {
    companion object {
        private val FIELDS = setOf("from", "to", "text", "class", "send_at", "validity_minutes", "reference", "report_url")
        /** The last reason [read] refused, per thread (the API runs one request per thread). */
        val lastError: ThreadLocal<String> = ThreadLocal.withInitial { "Check the request." }

        fun read(b: Map<String, Any?>, maxNumbers: Int): SendBody? {
            fun no(msg: String): SendBody? { lastError.set(msg); return null }
            b.keys.firstOrNull { it !in FIELDS }?.let { return no("Unknown field \"${it.take(40)}\". Allowed: ${FIELDS.joinToString(", ")}.") }
            val from = (b["from"] as? String)?.trim()?.takeIf { it.length in 1..15 } ?: return no("from must be your sender name (up to 11 letters) or a phone number (up to 15 digits).")
            val to = when (val t = b["to"]) {
                is String -> listOf(t)
                is List<*> -> t.map { it as? String ?: return no("to must be a phone number or a list of phone numbers as text.") }
                else -> return no("to must be a phone number or a list of phone numbers.")
            }
            if (to.isEmpty() || to.size > maxNumbers) return no("to must have 1 to $maxNumbers numbers.")
            if (to.any { it.length > 20 }) return no("Each number in to must be at most 20 characters.")
            val text = b["text"] as? String ?: return no("text is required.")
            if (text.isEmpty() || text.length > 2_000) return no("text must be 1 to 2,000 characters.")
            val cls = (b["class"] ?: "transactional") as? String ?: return no("class must be otp, transactional or marketing.")
            if (cls.lowercase() !in setOf("otp", "transactional", "marketing")) return no("class must be otp, transactional or marketing.")
            val sendAt = b["send_at"]?.let { v -> (v as? String)?.let { runCatching { OffsetDateTime.parse(it).toInstant() }.getOrNull() }
                ?: return no("send_at must be a date and time with its offset, like 2026-12-20T09:00:00+01:00.") }
            val validity = b["validity_minutes"]?.let { v -> (v as? Long)?.takeIf { it in 1..4320 }?.let { Duration.ofMinutes(it) }
                ?: return no("validity_minutes must be a whole number from 1 to 4320.") }
            val reference = b["reference"]?.let { v -> (v as? String)?.takeIf { it.length in 1..64 && it.all { c -> c.code in 0x20..0x7E } }
                ?: return no("reference must be 1 to 64 plain characters.") }
            val reportUrl = b["report_url"]?.let { v -> (v as? String)?.trim() ?: return no("report_url must be an https:// address.") }
            reportUrl?.let { u -> WebhookUrl.problem(u)?.let { return no("report_url: $it") } }
            return SendBody(from, to, text, cls.lowercase(), sendAt, validity, reference, reportUrl)
        }
    }
}
