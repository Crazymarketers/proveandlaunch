// Starts a full gateway on a free local port with in-memory stores and the loopback sender, for end-to-end tests.
package com.proveandlaunch.smsgateway

import com.proveandlaunch.smsgateway.billing.InMemoryLedger
import com.proveandlaunch.smsgateway.billing.InMemoryPriceBook
import com.proveandlaunch.smsgateway.ops.MemoryAuditSink
import com.proveandlaunch.smsgateway.policy.ContentFilter
import com.proveandlaunch.smsgateway.policy.ContentRule
import com.proveandlaunch.smsgateway.policy.InMemoryDnd
import com.proveandlaunch.smsgateway.policy.RuleLevel
import com.proveandlaunch.smsgateway.smpp.TlsSettings
import com.proveandlaunch.smsgateway.text.Network
import java.nio.file.Files
import java.nio.file.Path
import java.security.KeyStore
import java.time.Clock
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManagerFactory

class TestGateway private constructor(val gateway: Gateway, val ledger: InMemoryLedger, val audit: MemoryAuditSink, private val keystore: Path?) : AutoCloseable {
    val port: Int get() = gateway.port
    fun openBinds(accountId: String) = gateway.binds.open(accountId)
    fun pendingReports(accountId: String) = gateway.reports.pending(accountId)

    /** An SSL context that trusts only the throwaway certificate this test made. */
    fun clientTrust(): SSLContext {
        val ks = KeyStore.getInstance("PKCS12").apply { Files.newInputStream(keystore!!).use { load(it, PASS.toCharArray()) } }
        val tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(ks) }
        return SSLContext.getInstance("TLS").apply { init(null, tmf.trustManagers, null) }
    }

    override fun close() { gateway.close(); keystore?.let { Files.deleteIfExists(it) } }

    companion object {
        private const val PASS = "test-only-pass"

        fun start(accounts: List<SmppAccount>, tls: Boolean, maxFailures: Int, configure: (GatewayConfig) -> GatewayConfig = { it }): TestGateway {
            val ledger = InMemoryLedger().apply { credit("tenant-1", "NGN", 10_000_000) }
            val prices = InMemoryPriceBook().apply {
                MessageClass.entries.forEach { c -> Network.entries.forEach { n -> set("NG", n, c, "NGN", 400) } }
            }
            val audit = MemoryAuditSink()
            val keystore = if (tls) makeKeystore() else null
            val gw = Gateway.start(
                configure(GatewayConfig(host = "127.0.0.1", port = 0, maxFailures = maxFailures,
                    tls = keystore?.let { TlsSettings(it, PASS) })),
                accounts = InMemoryAccountStore(accounts), prices = prices, ledger = ledger, dnd = InMemoryDnd(emptySet()),
                filter = ContentFilter(listOf(ContentRule("loan approved", RuleLevel.BLOCK), ContentRule("free bet", RuleLevel.SPAM))),
                sender = LoopbackSender(), audit = audit, clock = middayInLagos(),
            )
            return TestGateway(gw, ledger, audit, keystore)
        }

        /**
         * A ticking clock set to about midday in Lagos. A plain SMPP message is marketing, which waits for Nigeria's
         * promo hours (08:00 to 20:00); on the real clock these tests failed every evening.
         */
        private fun middayInLagos(): Clock {
            val zone = java.time.ZoneId.of("Africa/Lagos")
            val now = java.time.ZonedDateTime.now(zone)
            return Clock.offset(Clock.systemUTC(), java.time.Duration.between(now, now.with(java.time.LocalTime.NOON)))
        }

        /** A self-signed certificate made with the JDK's keytool, so tests need no files in the repo. */
        private fun makeKeystore(): Path {
            val dir = Files.createTempDirectory("smsgw-tls")
            val ks = dir.resolve("test.p12")
            val keytool = Path.of(System.getProperty("java.home"), "bin", "keytool").toString()
            val p = ProcessBuilder(keytool, "-genkeypair", "-alias", "smsgw", "-keyalg", "EC", "-groupname", "secp256r1",
                "-dname", "CN=localhost", "-ext", "SAN=ip:127.0.0.1", "-validity", "2", "-storetype", "PKCS12",
                "-keystore", ks.toString(), "-storepass", PASS, "-keypass", PASS).redirectErrorStream(true).start()
            check(p.waitFor() == 0) { p.inputStream.readAllBytes().decodeToString() }
            return ks
        }
    }
}
