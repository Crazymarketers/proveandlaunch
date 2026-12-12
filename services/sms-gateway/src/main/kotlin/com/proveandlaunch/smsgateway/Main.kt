// Entry point. This first step runs only in development mode (in-memory logins, prices and credit, loopback
// sending). Production needs the Postgres store and real routes from the next steps, and refuses to start without them.
package com.proveandlaunch.smsgateway

import com.proveandlaunch.smsgateway.auth.IpAllowList
import com.proveandlaunch.smsgateway.auth.PasswordHasher
import com.proveandlaunch.smsgateway.billing.InMemoryLedger
import com.proveandlaunch.smsgateway.billing.InMemoryPriceBook
import com.proveandlaunch.smsgateway.ops.HealthServer
import com.proveandlaunch.smsgateway.ops.StdoutAuditSink
import com.proveandlaunch.smsgateway.policy.ContentFilter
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
    if (env["SMSGW_MODE"] != "dev") {
        System.err.println("Only development mode exists so far (SMSGW_MODE=dev). Production needs the Postgres store from the next step.")
        exitProcess(2)
    }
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
    val health = HealthServer(env["SMSGW_HEALTH_HOST"] ?: "127.0.0.1", env["SMSGW_HEALTH_PORT"]?.toInt() ?: 8275) {
        mapOf("binds" to gw.binds.total(), "queued" to gw.queue.size(), "held" to gw.queue.heldCount())
    }
    Runtime.getRuntime().addShutdownHook(Thread { health.close(); gw.close() })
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
