// Entry point. Two modes: development (in-memory logins, prices and credit, loopback sending) and database (logins,
// prices, saving and charging in Postgres through the messaging.gw_* functions). Sending to real partners comes in the
// next step; until then database mode needs SMSGW_ALLOW_LOOPBACK=true (staging only) and refuses to start without it.
package com.proveandlaunch.smsgateway

import com.proveandlaunch.smsgateway.auth.IpAllowList
import com.proveandlaunch.smsgateway.auth.PasswordHasher
import com.proveandlaunch.smsgateway.billing.InMemoryLedger
import com.proveandlaunch.smsgateway.billing.InMemoryPriceBook
import com.proveandlaunch.smsgateway.db.Db
import com.proveandlaunch.smsgateway.db.PgAccountStore
import com.proveandlaunch.smsgateway.db.PgMessageStore
import com.proveandlaunch.smsgateway.db.PgPriceBook
import com.proveandlaunch.smsgateway.db.Recovery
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
 * Database mode. Needs SMSGW_DATABASE_URL (jdbc:postgresql://…?sslmode=require), SMSGW_DATABASE_PASSWORD for the
 * gateway's own role, and SMSGW_TEXT_KEY (the app's RECORDINGS_ENCRYPTION_KEY, base64, 32 bytes) to encrypt texts.
 */
private fun runDb(env: Map<String, String>) {
    fun need(k: String) = env[k]?.takeIf { it.isNotBlank() } ?: run { System.err.println("$k is required in db mode."); exitProcess(2) }
    if (env["SMSGW_ALLOW_LOOPBACK"] != "true") {
        System.err.println("Sending to partners isn't built yet. For staging only, set SMSGW_ALLOW_LOOPBACK=true (messages are not really sent).")
        exitProcess(2)
    }
    val config = GatewayConfig.fromEnv(env)
    val clock = Clock.systemUTC()
    val audit = StdoutAuditSink(clock)
    val db = Db(need("SMSGW_DATABASE_URL"), env["SMSGW_DATABASE_USER"] ?: "proveandlaunch_smsgw", need("SMSGW_DATABASE_PASSWORD"),
        env["SMSGW_DATABASE_POOL"]?.toInt() ?: 4)
    val crypto = TenantCrypto(java.util.Base64.getDecoder().decode(need("SMSGW_TEXT_KEY")))
    val status = StatusWriter(db, audit)
    val recovered = Recovery(db, crypto, status, audit).load(config.maxQueuedTotal / 2)
    val gw = Gateway.start(config, PgAccountStore(db, clock), PgPriceBook(db, clock), InMemoryLedger(), InMemoryDnd(emptySet()),
        ContentFilter(loadContentRules(db)), LoopbackSender(), audit, clock, store = PgMessageStore(db, crypto), status = status, recovered = recovered)
    serve(env, gw) { status.close(); db.close() }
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
 * The super admin's content rules (messaging.content_rules through gw_config), read at start. Country- and
 * network-specific rules apply everywhere for now (stricter, never looser); reloading without a restart comes later.
 */
internal fun loadContentRules(db: Db): List<ContentRule> = db.use { c ->
    c.prepareStatement("select e->>'pattern', e->>'action' from jsonb_array_elements(messaging.gw_config()->'content_rules') e where e->>'applies_to' = 'text'").use { ps ->
        ps.executeQuery().use { rs -> buildList { while (rs.next()) {
            val level = when (rs.getString(2)) { "block" -> RuleLevel.BLOCK; "hold" -> RuleLevel.HOLD; else -> RuleLevel.WARN }
            add(ContentRule(rs.getString(1), level))
        } } }
    }
}
