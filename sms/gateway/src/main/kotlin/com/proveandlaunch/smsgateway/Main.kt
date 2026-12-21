// Entry point. Two modes: development (in-memory logins, prices and credit, loopback sending) and database (logins,
// prices, saving and charging in Postgres through the messaging.gw_* functions). Sending to real partners comes in the
// next step; until then database mode needs SMSGW_ALLOW_LOOPBACK=true (staging only) and refuses to start without it.
package com.proveandlaunch.smsgateway

import com.proveandlaunch.smsgateway.http.HttpApi
import com.proveandlaunch.smsgateway.http.HttpApiConfig
import com.proveandlaunch.smsgateway.db.PgApiKeyStore
import com.proveandlaunch.smsgateway.db.PgApiReads
import com.proveandlaunch.smsgateway.db.PgIdempotency
import com.proveandlaunch.smsgateway.smpp.serverSslContext
import com.proveandlaunch.smsgateway.auth.IpAllowList
import com.proveandlaunch.smsgateway.auth.PasswordHasher
import com.proveandlaunch.smsgateway.billing.InMemoryLedger
import com.proveandlaunch.smsgateway.billing.InMemoryPriceBook
import com.proveandlaunch.smsgateway.db.Db
import com.proveandlaunch.smsgateway.db.PgAccountStore
import com.proveandlaunch.smsgateway.db.PgMessageStore
import com.proveandlaunch.smsgateway.db.PgPriceBook
import com.proveandlaunch.smsgateway.db.Lease
import com.proveandlaunch.smsgateway.db.PgDurable
import com.proveandlaunch.smsgateway.db.PgPartnerSource
import com.proveandlaunch.smsgateway.partners.PartnerPool
import com.proveandlaunch.smsgateway.partners.RoutingSender
import com.proveandlaunch.smsgateway.db.StatusWriter
import com.proveandlaunch.smsgateway.db.TenantCrypto
import com.proveandlaunch.smsgateway.ops.HealthServer
import com.proveandlaunch.smsgateway.ops.StdoutAuditSink
import com.proveandlaunch.smsgateway.policy.ContentFilter
import com.proveandlaunch.smsgateway.policy.ContentRule
import com.proveandlaunch.smsgateway.policy.RuleLevel
import com.proveandlaunch.smsgateway.policy.InMemoryDnd
import com.proveandlaunch.smsgateway.text.Network
import java.nio.file.Files
import java.nio.file.Path
import java.time.Clock
import java.util.Properties
import kotlin.system.exitProcess

fun main(args: Array<String>) {
    // `hash-password` reads one password from stdin and prints its hash, so dev logins never hold plain passwords.
    if (args.firstOrNull() == "hash-password") {
        val pw = readlnOrNull()?.trimEnd('\n', '\r').orEmpty()
        require(pw.length in 6..8) { "SMPP passwords are 6 to 8 characters" }
        println(PasswordHasher.hash(pw))
        return
    }
    val env = System.getenv()
    when (env["SMSGW_MODE"]) {
        "dev" -> runDev(env)
        "db" -> runDb(env)
        else -> {
            System.err.println("Set SMSGW_MODE to dev (in memory) or db (Postgres).")
            exitProcess(2)
        }
    }
}

private fun runDev(env: Map<String, String>) {
    val config = GatewayConfig.fromEnv(env)
    val accountsFile = env["SMSGW_DEV_ACCOUNTS"] ?: run {
        System.err.println("Set SMSGW_DEV_ACCOUNTS to a dev logins file (see dev-accounts.example.properties).")
        exitProcess(2)
    }
    val accounts = loadDevAccounts(Path.of(accountsFile))
    val clock = Clock.systemUTC()
    val ledger = InMemoryLedger()
    accounts.forEach { ledger.credit(it.tenantId, it.currency, 100_000_000) }
    val prices = InMemoryPriceBook().apply {
        MessageClass.entries.forEach { c -> set("NG", null as Network?, c, "NGN", 400) }
    }
    val gw = Gateway.start(config, InMemoryAccountStore(accounts), prices, ledger, InMemoryDnd(emptySet()), ContentFilter(emptyList()), LoopbackSender(), StdoutAuditSink(clock), clock)
    serve(env, gw) {}
}

/**
 * Database mode. Needs SMSGW_DATABASE_URL (jdbc:postgresql://host/db?sslmode=verify-full; no password in it),
 * SMSGW_DATABASE_PASSWORD for the gateway's own role, and SMSGW_TEXT_KEY (SMS_TEXT_KEY: base64, 32 bytes, used for SMS
 * texts only, finding S-034).
 *
 * Messages go out through the partners the super admin set up (SMSGW_PARTNER_KEY opens their passwords). For trying
 * the gateway without partners, the loopback sender never sends anything: allowed only when SMSGW_ENV is local or
 * staging and SMSGW_ALLOW_LOOPBACK=true, and every message is then reported as unknown, never delivered (S-035).
 */
private fun runDb(env: Map<String, String>) {
    fun need(k: String) = env[k]?.takeIf { it.isNotBlank() } ?: run { System.err.println("$k is required in db mode."); exitProcess(2) }
    val stage = env["SMSGW_ENV"] ?: run { System.err.println("Set SMSGW_ENV to local, staging or production."); exitProcess(2) }
    val loopback = env["SMSGW_ALLOW_LOOPBACK"] == "true"
    if (loopback && stage !in setOf("local", "staging")) {
        System.err.println("The loopback sender sends nothing, so it is only for SMSGW_ENV local or staging.")
        exitProcess(2)
    }
    val config = GatewayConfig.fromEnv(env)
    val clock = Clock.systemUTC()
    val audit = StdoutAuditSink(clock)
    val url = need("SMSGW_DATABASE_URL")
    val user = env["SMSGW_DATABASE_USER"] ?: "proveandlaunch_smsgw"
    val password = need("SMSGW_DATABASE_PASSWORD")
    // Only one gateway sends at a time (finding S-032). The lease lives on its own connection; if that connection
    // is lost the lease is too, so the gateway stops rather than risk two senders.
    val lease = Lease(url, user, password, audit)
    if (!lease.acquire()) { System.err.println("Another gateway holds the sending lease. Stop it first."); exitProcess(3) }
    val db = Db(url, user, password, env["SMSGW_DATABASE_POOL"]?.toInt() ?: 4)
    // The status writer has its own connection, so a busy accept path can't starve it (finding S-041).
    val statusDb = Db(url, user, password, 1)
    val crypto = TenantCrypto(java.util.Base64.getDecoder().decode(need("SMSGW_TEXT_KEY")))
    val status = StatusWriter(statusDb, audit)
    val filter = ContentFilter(loadContentRules(db))
    // Promotion hours and blocked countries (migration 0108): loaded before the first message, then every minute.
    val promoHours = com.proveandlaunch.smsgateway.policy.PromoHours()
    val blocked = com.proveandlaunch.smsgateway.policy.BlockedCountries()
    loadCountryRules(db, promoHours, blocked, audit)
    // Answers to HELP and STOP go back on the partner they came from, once the partners are loaded (below).
    val poolRef = java.util.concurrent.atomic.AtomicReference<PartnerPool?>(null)
    val autoReplies = if (loopback) null else AutoReplies({ id -> poolRef.get()?.connection(id) }, audit, clock, blocked, filter)
    // Partner reports reach the gateway once it exists; until then (start-up) they are looked up again shortly.
    var gwRef: Gateway? = null
    // Replies from phones get their own connection (PgInbound), so they never wait behind the accept path.
    val inboundDb = if (loopback) null else Db(url, user, password, 1)
    // The resend fingerprint's key comes from the text key, so no new secret is needed and it differs per install.
    val inbound = inboundDb?.let { com.proveandlaunch.smsgateway.db.PgInbound(it, crypto, audit,
        java.security.MessageDigest.getInstance("SHA-256").digest("sms-inbound-dedupe:".toByteArray() + java.util.Base64.getDecoder().decode(need("SMSGW_TEXT_KEY")))) }
    // HTTP-only partners post their delivery reports to SMSGW_PUBLIC_URL/v1/partner-reports/<partner>/<secret>
    // (migration 0107). The address must be https outside local development, as the reports reach us over the internet.
    val reportTokens = if (loopback) null else com.proveandlaunch.smsgateway.partners.PartnerReportTokens(java.util.Base64.getDecoder().decode(need("SMSGW_PARTNER_KEY")))
    val publicUrl = env["SMSGW_PUBLIC_URL"]?.takeIf { it.isNotBlank() }?.also {
        if (stage != "local" && !it.startsWith("https://")) { System.err.println("SMSGW_PUBLIC_URL must start with https://."); exitProcess(2) }
    }
    val pool = if (loopback) null else PartnerPool(
        PgPartnerSource(db, java.util.Base64.getDecoder().decode(need("SMSGW_PARTNER_KEY"))),
        onReceipt = { r -> gwRef?.receipt(r) ?: audit.record("receipt.early", mapOf("partner" to r.partnerId)) },
        audit = audit, clock = clock, allowPrivate = stage == "local",
        // Production: TLS or a private line for every partner (finding S-044).
        requireSecure = stage == "production",
        // A HELP or STOP may be due an automatic answer (migration 0109); it is sent off this thread.
        onInbound = { m -> inbound!!.save(m)?.let { r -> autoReplies?.send(r) } },
        reportUrl = { id -> reportTokens?.url(publicUrl, id) },
    ).also { it.reload(); poolRef.set(it) }
    // Moved numbers (number lookups, migration 0120), loaded now and every 15 minutes below.
    val ported = com.proveandlaunch.smsgateway.policy.PortedNumbers()
    if (pool != null) try { loadPortedNumbers(db, ported, audit); audit.record("ported.loaded", mapOf("numbers" to ported.size())) }
        catch (e: Exception) { audit.record("ported.load_failed", mapOf("error" to e.javaClass.simpleName)) }
    val routing = pool?.let { RoutingSender(it, audit, ported = ported) }
    val sender: MessageSender = routing ?: run {
        audit.record("gateway.loopback", mapOf("env" to stage, "note" to "nothing is sent; every message reports unknown"))
        LoopbackSender(ReportState.UNKNOWN)
    }
    val gw = Gateway.start(config, PgAccountStore(db, clock), PgPriceBook(db, clock), InMemoryLedger(), InMemoryDnd(emptySet()),
        filter, sender, audit, clock, store = PgMessageStore(db, crypto), status = status,
        durable = PgDurable(db, crypto, status, audit, clock), promoHours = promoHours, blocked = blocked)
    gwRef = gw
    // The super admin's rules are reloaded every minute, like prices (finding S-040); a failed reload keeps the last.
    Thread.ofPlatform().daemon(true).name("smsgw-rules").start {
        var tick = 0
        while (true) {
            try { Thread.sleep(60_000) } catch (_: InterruptedException) { return@start }
            // The moved-numbers list can be large, so every 15 minutes rather than every minute.
            if (pool != null && ++tick % 15 == 0) try { loadPortedNumbers(db, ported, audit) } catch (e: Exception) { audit.record("ported.reload_failed", mapOf("error" to e.javaClass.simpleName)) }
            try { filter.replace(loadContentRules(db)) } catch (e: Exception) { audit.record("rules.reload_failed", mapOf("error" to e.javaClass.simpleName)) }
            try { loadCountryRules(db, promoHours, blocked, audit) } catch (e: Exception) { audit.record("countries.reload_failed", mapOf("error" to e.javaClass.simpleName)) }
            // Partners and routes on the same timer: new partners bind, paused ones unbind.
            try { pool?.reload() } catch (e: Exception) { audit.record("partners.reload_failed", mapOf("error" to e.javaClass.simpleName)) }
        }
    }
    // Partner binds to the database every 30 seconds, so a partner down (or this gateway gone quiet) reaches a person.
    // Its own connection, so a slow report never holds the accept path's pool (S-041, S-085). Any failure keeps the
    // loop going (a dead thread would read as "gateway silent"), and is logged once when it starts and once when it ends.
    val statusReportDb = pool?.let { Db(url, user, password, 1) }
    if (pool != null && statusReportDb != null) {
        val partnerStatus = com.proveandlaunch.smsgateway.db.PgPartnerStatus(statusReportDb)
        Thread.ofPlatform().daemon(true).name("smsgw-partner-status").start {
            var failing = false
            while (true) {
                try { Thread.sleep(30_000) } catch (_: InterruptedException) { return@start }
                try {
                    partnerStatus.report(pool.status())
                    if (failing) { failing = false; audit.record("partners.status_recovered", emptyMap()) }
                } catch (e: Throwable) {
                    if (!failing) { failing = true; audit.record("partners.status_failed", mapOf("error" to e.javaClass.simpleName)) }
                }
            }
        }
    }
    // One re-send of a quiet transactional or OTP message through another partner, every 30 seconds, on its own
    // connection. Off in loopback mode, where nothing is sent anyway.
    val resendDb = routing?.let { Db(url, user, password, 1) }
    val resender = if (routing != null && resendDb != null)
        com.proveandlaunch.smsgateway.partners.Resender(com.proveandlaunch.smsgateway.db.PgResend(resendDb, crypto, audit), routing, status, audit,
            onTaken = { p, r -> gw.forgetInFlight(p, r) }).start()
    else null
    // Test texts to our own handsets through each partner, every minute, on their own connection (IND-024 G9). The
    // database decides whether any are due (off until the super admin turns them on); their reports are claimed before
    // the gateway looks for a business message.
    val probeDb = pool?.let { Db(url, user, password, 1) }
    val prober = if (pool != null && probeDb != null)
        com.proveandlaunch.smsgateway.partners.Prober(com.proveandlaunch.smsgateway.db.PgProbes(probeDb), { id -> pool.link(id) }, audit, clock)
            .also { p -> gw.probeReports = p::claimReport; gw.probeUnmatched = p::unmatchedReport }.start()
    else null
    lease.watch { audit.record("gateway.lease_lost", emptyMap()); Runtime.getRuntime().halt(4) }
    val intake = if (pool != null && reportTokens != null) com.proveandlaunch.smsgateway.partners.PartnerReportIntake(pool, reportTokens,
        { r -> gw.receipt(r) }, audit) else null
    val api = startHttpApi(env, stage, config, gw, db, clock, audit, intake)
    // Delivery reports to businesses' webhooks: on whenever SMSGW_WEBHOOK_KEY is set (reports wait in the database
    // until then). Its own connection, so slow receivers never hold the accept path's pool.
    val hooksDb = env["SMSGW_WEBHOOK_KEY"]?.takeIf { it.isNotBlank() }?.let { Db(url, user, password, 1) }
    val hooks = hooksDb?.let {
        com.proveandlaunch.smsgateway.http.WebhookSender(com.proveandlaunch.smsgateway.db.PgWebhookStore(it),
            com.proveandlaunch.smsgateway.http.WebhookSigner(java.util.Base64.getDecoder().decode(env["SMSGW_WEBHOOK_KEY"])),
            // Plain http and local addresses only when developing on one machine.
            com.proveandlaunch.smsgateway.http.WebhookPoster(allowLocal = stage == "local"), audit, clock)
    }
    // Campaigns from the web app, released at each campaign's speed. Feeding stops while the queue is three-quarters
    // full, so SMPP and API traffic (and codes above all) still get in (sms/design/queuing.md, back-pressure).
    val campaignsDb = Db(url, user, password, 1)
    val feeder = com.proveandlaunch.smsgateway.campaign.CampaignFeeder(com.proveandlaunch.smsgateway.db.PgCampaignStore(campaignsDb), gw.pipeline,
        { t, ref, enc -> crypto.decrypt(t, ref, enc) }, audit, clock, promoHours = promoHours, queueRoom = { gw.queue.size() < config.maxQueuedTotal * 3 / 4 })
    serve(env, gw) { prober?.close(); probeDb?.close(); autoReplies?.close(); resender?.close(); resendDb?.close(); inboundDb?.close(); statusReportDb?.close(); feeder.close(); campaignsDb.close(); hooks?.close(); hooksDb?.close(); api?.close(); pool?.close(); status.close(); db.close(); statusDb.close(); lease.close() }
}

/**
 * The HTTP API on SMSGW_HTTP_PORT (unset or 0 = off), sharing the gateway's acceptance path. TLS uses the same
 * keystore as the SMPP port; in production it is required, so keys never cross the internet in the clear.
 */
private fun startHttpApi(env: Map<String, String>, stage: String, config: GatewayConfig, gw: Gateway, db: Db, clock: java.time.Clock,
                         audit: com.proveandlaunch.smsgateway.ops.AuditSink,
                         partnerReports: com.proveandlaunch.smsgateway.partners.PartnerReportIntake? = null): HttpApi? {
    val port = env["SMSGW_HTTP_PORT"]?.toIntOrNull() ?: 0
    if (port == 0) return null
    val host = env["SMSGW_HTTP_HOST"] ?: "0.0.0.0"
    if (stage == "production" && config.tls == null) {
        System.err.println("The HTTP API needs TLS in production: set SMSGW_TLS_KEYSTORE."); exitProcess(2)
    }
    // Outside production, plain HTTP only on a loopback or private address (finding S-058): staging keys are real
    // keys too, and must not cross the internet in the clear.
    val bindAddr = java.net.InetAddress.getByName(host)
    if (config.tls == null && !(bindAddr.isLoopbackAddress || bindAddr.isSiteLocalAddress)) {
        System.err.println("The HTTP API without TLS may only listen on a loopback or private address: set SMSGW_HTTP_HOST or SMSGW_TLS_KEYSTORE."); exitProcess(2)
    }
    // Slow clients can't hold a request open: the JDK server's own limits, set before it starts (seconds). These
    // limit, not stop, a slow-connection flood (finding S-054): in production the port sits behind a reverse proxy
    // with per-address connection caps (sms/design/http-api.md, "Hosting").
    System.setProperty("sun.net.httpserver.maxReqTime", "10")
    System.setProperty("sun.net.httpserver.maxRspTime", "60")
    System.setProperty("sun.net.httpserver.maxReqHeaders", "50")
    return HttpApi(
        HttpApiConfig(host = host, port = port, tls = config.tls?.let(::serverSslContext)),
        PgApiKeyStore(db, clock), gw.pipeline, PgPriceBook(db, clock), InMemoryDnd(emptySet()), PgApiReads(db, clock), PgIdempotency(db),
        audit, clock, config.defaultCountry,
        // People's SMS sign-ins (migration 0106): the same store SMPP binds use, so one username and password work on both.
        signins = PgAccountStore(db, clock),
        partnerReports = partnerReports,
    ).start()
}

private fun serve(env: Map<String, String>, gw: Gateway, onStop: () -> Unit) {
    val health = HealthServer(env["SMSGW_HEALTH_HOST"] ?: "127.0.0.1", env["SMSGW_HEALTH_PORT"]?.toInt() ?: 8275) {
        mapOf("binds" to gw.binds.total(), "queued" to gw.queue.size(), "held" to gw.queue.heldCount())
    }
    // Graceful stop: close the doors and the send loop first, then write the last status changes.
    Runtime.getRuntime().addShutdownHook(Thread { health.close(); gw.close(); onStop() })
    Thread.currentThread().join()
}

/**
 * Dev logins from a properties file: `acme.password_hash`, `acme.ips` (comma separated), `acme.senders` and so on,
 * one prefix per login. See dev-accounts.example.properties.
 */
internal fun loadDevAccounts(path: Path): List<SmppAccount> {
    val p = Properties().apply { Files.newBufferedReader(path).use { load(it) } }
    val names = p.stringPropertyNames().map { it.substringBefore('.') }.toSortedSet()
    return names.map { n ->
        fun get(k: String) = p.getProperty("$n.$k") ?: error("$n.$k is missing in $path")
        fun list(k: String) = get(k).split(',').map(String::trim).filter(String::isNotEmpty)
        val tps = get("tps").toDouble()
        SmppAccount(
            id = "dev-$n", tenantId = get("tenant"), systemId = n, passwordHash = get("password_hash"),
            allowedIps = IpAllowList.parse(list("ips")), maxBinds = get("max_binds").toInt(), tps = tps,
            burst = tps.toInt().coerceAtLeast(1), senders = list("senders").toSet(), countries = list("countries").toSet(),
            classes = list("classes").map { MessageClass.valueOf(it) }.toSet(), defaultClass = MessageClass.valueOf(get("default_class")),
            currency = get("currency"), maxQueued = get("max_queued").toInt(), active = true,
        )
    }
}

/**
 * The super admin's content rules (messaging.content_rules through gw_config), text and sender rules both. Country-
 * and network-specific rules apply everywhere for now (stricter, never looser). An action we don't recognise blocks,
 * so a new kind of rule never fails open (finding S-040).
 */
internal fun loadContentRules(db: Db): List<ContentRule> = db.use { c ->
    c.prepareStatement("select e->>'pattern', e->>'action', e->>'applies_to' from jsonb_array_elements(messaging.gw_config()->'content_rules') e").use { ps ->
        ps.executeQuery().use { rs -> buildList { while (rs.next()) {
            add(ContentRule(rs.getString(1), ruleLevel(rs.getString(2)), forSender = rs.getString(3) == "sender"))
        } } }
    }
}

/**
 * The super admin's promotion hours and blocked countries (migration 0108), each swapped in whole. Blocks load first
 * and alone; a promotion-hours row Java can't read is skipped and audited (S-355).
 */
internal fun loadCountryRules(db: Db, hours: com.proveandlaunch.smsgateway.policy.PromoHours, blocked: com.proveandlaunch.smsgateway.policy.BlockedCountries,
                               audit: com.proveandlaunch.smsgateway.ops.AuditSink? = null) = db.use { c ->
    // Blocks first and on their own (S-355): a bad hours row must never stop a new block from taking effect.
    val countries = c.prepareStatement("select jsonb_array_elements_text(messaging.gw_config()->'blocked_countries')").use { ps ->
        ps.executeQuery().use { rs -> buildSet { while (rs.next()) add(rs.getString(1)) } }
    }
    blocked.replace(countries)
    // A row Java can't read is skipped and recorded, not the whole set: other countries keep their hours.
    val windows = c.prepareStatement("select e->>'country', e->>'zone', (e->>'day')::int, e->>'opens', e->>'closes' from jsonb_array_elements(messaging.gw_config()->'promo_hours') e").use { ps ->
        ps.executeQuery().use { rs -> buildList { while (rs.next()) {
            val country = rs.getString(1)
            try {
                add(com.proveandlaunch.smsgateway.policy.PromoHours.Window(country, java.time.ZoneId.of(rs.getString(2)), rs.getInt(3),
                    java.time.LocalTime.parse(rs.getString(4)), java.time.LocalTime.parse(rs.getString(5))))
            } catch (e: Exception) { audit?.record("promo_hours.bad_row", mapOf("country" to country, "error" to e.javaClass.simpleName)) }
        } } }
    }
    hours.replace(windows)
}

/** A rule's action as a level; anything unknown is the strictest. */
internal fun ruleLevel(action: String?): RuleLevel = when (action) {
    "warn" -> RuleLevel.WARN; "hold" -> RuleLevel.HOLD; "spam" -> RuleLevel.SPAM; else -> RuleLevel.BLOCK
}

/** Loads the numbers that moved network from messaging.gw_ported_numbers(); a failed load keeps the last list. */
internal fun loadPortedNumbers(db: Db, into: com.proveandlaunch.smsgateway.policy.PortedNumbers, audit: com.proveandlaunch.smsgateway.ops.AuditSink? = null) = db.use { c ->
    // Streamed in pieces (the driver only does that outside autocommit), one shared string per network name (S-391).
    val was = c.autoCommit
    c.autoCommit = false
    try {
        c.prepareStatement("select msisdn, network from messaging.gw_ported_numbers()").use { ps ->
            ps.queryTimeout = 60
            ps.fetchSize = 10_000
            ps.executeQuery().use { rs ->
                val names = HashMap<String, String>()
                val m = HashMap<Long, String>()
                while (rs.next()) { val n = rs.getString(2); m[rs.getLong(1)] = names.getOrPut(n) { n } }
                into.replace(m)
                // gw_ported_numbers stops at 2,000,000: reaching it means some moved numbers go by prefix.
                if (m.size >= 2_000_000) audit?.record("ported.limit_reached", mapOf("numbers" to m.size))
            }
        }
        c.commit()
    } catch (e: Exception) { c.rollback(); throw e } finally { c.autoCommit = was }
}
