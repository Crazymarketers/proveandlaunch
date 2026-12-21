// Settings for the gateway, read from environment variables (Twelve-Factor). Names are listed in the README and
// in sms/gateway/.env.example; values never go in the repo.
package com.proveandlaunch.smsgateway

import com.proveandlaunch.smsgateway.smpp.TlsSettings
import java.nio.file.Path
import java.time.Duration

/** Everything that may differ between development and production. Defaults are the safe production choice. */
data class GatewayConfig(
    /** Address to listen on. */
    val host: String = "0.0.0.0",
    /** SMPP port; 2775 is the usual plain port. 0 picks a free port (tests). */
    val port: Int = 2775,
    /** TLS keystore; when set, the port speaks only TLS. */
    val tls: TlsSettings? = null,
    /** Failed binds from one address before it is locked. */
    val maxFailures: Int = 5,
    /** How long failures count, and so how long a lockout lasts. */
    val lockout: Duration = Duration.ofMinutes(15),
    /** A connection that hasn't sent a bind in this time is closed, so idle sockets can't pile up. */
    val bindTimeoutMs: Long = 10_000,
    /** Silence after which a bound connection is checked with enquire_link (and dropped if it doesn't answer). */
    val enquireLinkMs: Int = 60_000,
    /** Connections accepted at once across all logins, bound or not. */
    val maxConnections: Int = 500,
    /** Connections from one address at once, bound or not. */
    val maxConnectionsPerIp: Int = 20,
    /** Longest message, in SMS parts. */
    val maxParts: Int = 10,
    /** Calling code for numbers written with a leading 0. */
    val defaultCountry: String = "234",
    /** system_id we answer binds with. */
    val serverSystemId: String = "PLGW",
    /** Delivery reports kept per login while no receiver is bound (about 200 bytes each). */
    val maxPendingReports: Int = 10_000,
    /** Messages waiting in memory across all logins. Sized for the 256 MiB heap in the Dockerfile. */
    val maxQueuedTotal: Int = 50_000,
    /** Database mode: how often the sweep looks for released and orphaned messages. */
    val sweepEveryMs: Long = 30_000,
    /** Messages remembered while waiting for a partner's report; older ones are settled through the database. */
    val maxInFlight: Int = 200_000,
) {
    companion object {
        /** Reads SMSGW_* variables; anything missing keeps its default. */
        fun fromEnv(env: Map<String, String> = System.getenv()): GatewayConfig {
            val d = GatewayConfig()
            val tlsPath = env["SMSGW_TLS_KEYSTORE"]?.takeIf { it.isNotBlank() }
            val tls = tlsPath?.let {
                val pass = env["SMSGW_TLS_KEYSTORE_PASSWORD"]
                require(!pass.isNullOrEmpty()) { "SMSGW_TLS_KEYSTORE_PASSWORD is required with SMSGW_TLS_KEYSTORE" }
                TlsSettings(Path.of(it), pass)
            }
            return GatewayConfig(
                host = env["SMSGW_HOST"] ?: d.host,
                port = env["SMSGW_PORT"]?.toInt() ?: d.port,
                tls = tls,
                maxFailures = env["SMSGW_MAX_FAILED_BINDS"]?.toInt() ?: d.maxFailures,
                lockout = env["SMSGW_LOCKOUT_MINUTES"]?.toLong()?.let(Duration::ofMinutes) ?: d.lockout,
                maxConnections = env["SMSGW_MAX_CONNECTIONS"]?.toInt() ?: d.maxConnections,
                maxConnectionsPerIp = env["SMSGW_MAX_CONNECTIONS_PER_IP"]?.toInt() ?: d.maxConnectionsPerIp,
                maxParts = env["SMSGW_MAX_PARTS"]?.toInt() ?: d.maxParts,
                defaultCountry = env["SMSGW_DEFAULT_COUNTRY_CODE"] ?: d.defaultCountry,
            )
        }
    }
}
