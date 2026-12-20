// The single-sender lease (finding S-032): a Postgres session lock (messaging.gw_lease) held on a connection of its
// own for as long as the gateway runs. A second gateway, for example during a deploy, can't take it and won't start.
package com.proveandlaunch.smsgateway.db

import com.proveandlaunch.smsgateway.ops.AuditSink
import java.sql.Connection
import java.sql.DriverManager
import java.util.Properties

/** Takes and holds the lease. [watch] checks the connection every 10 seconds and calls back once if it is gone. */
class Lease(private val url: String, private val user: String, private val password: String, private val audit: AuditSink) : AutoCloseable {
    private var conn: Connection? = null
    @Volatile private var closed = false

    init { checkUrl(url) }

    fun acquire(): Boolean {
        val c = DriverManager.getConnection(url, Properties().apply {
            put("user", user); put("password", password); put("connectTimeout", "5"); put("ApplicationName", "sms-gateway-lease")
            // No socket timeout: this connection is idle on purpose; isValid() below checks it.
        })
        val got = c.prepareStatement("select messaging.gw_lease()").use { ps -> ps.executeQuery().use { rs -> rs.next(); rs.getBoolean(1) } }
        if (!got) { c.close(); return false }
        conn = c
        audit.record("gateway.lease_taken", emptyMap())
        return true
    }

    fun watch(onLost: () -> Unit) {
        Thread.ofPlatform().daemon(true).name("smsgw-lease").start {
            while (!closed) {
                try { Thread.sleep(10_000) } catch (_: InterruptedException) { return@start }
                val ok = try { conn?.isValid(5) == true } catch (_: Exception) { false }
                if (!ok && !closed) { onLost(); return@start }
            }
        }
    }

    override fun close() { closed = true; conn?.close() }
}
