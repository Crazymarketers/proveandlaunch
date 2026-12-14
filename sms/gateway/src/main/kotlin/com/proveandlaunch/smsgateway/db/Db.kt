// The gateway's connections to Postgres. The gateway's role can only call the messaging.gw_* functions (migration
// 0085), so this is a small fixed pool of plain JDBC connections rather than a full pool library (fewer dependencies).
package com.proveandlaunch.smsgateway.db

import java.sql.Connection
import java.sql.DriverManager
import java.util.Properties
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.TimeUnit

/**
 * A fixed number of connections, handed out one at a time. A broken connection is replaced on its next use. Every
 * call has a time limit (socket and statement) so a slow database never holds a client's submit for long.
 */
class Db(private val url: String, private val user: String?, private val password: String?, size: Int = 4) : AutoCloseable {
    init { checkUrl(url) }

    private val idle = ArrayBlockingQueue<Connection>(size)
    @Volatile private var open = 0
    private val max = size

    private fun connect(): Connection {
        val props = Properties().apply {
            user?.let { put("user", it) }
            password?.let { put("password", it) }
            put("connectTimeout", "5")       // seconds
            put("socketTimeout", "5")        // seconds: a hung query fails fast; a lost save answer is retried once (S-031)
            put("ApplicationName", "sms-gateway")
        }
        return DriverManager.getConnection(url, props).apply { autoCommit = true }
    }

    /** Runs [block] with a connection, waiting at most 2 seconds for a free one. */
    fun <T> use(block: (Connection) -> T): T {
        val conn = acquire()
        try {
            val out = block(conn)
            idle.offer(conn)
            return out
        } catch (e: Exception) {
            // A connection that failed mid-call may be in a bad state; drop it and let the next caller open a new one.
            discard(conn)
            throw e
        }
    }

    /** An idle connection that still works, or a new one while under the size, or waits for one to come back. */
    private fun acquire(): Connection {
        while (true) {
            val idleOne = idle.poll()
            if (idleOne != null) {
                if (runCatching { idleOne.isValid(1) }.getOrDefault(false)) return idleOne
                discard(idleOne)
                continue
            }
            val mayOpen = synchronized(this) { if (open < max) { open++; true } else false }
            if (mayOpen) {
                return try { connect() } catch (e: Exception) { synchronized(this) { open-- }; throw e }
            }
            val waited = idle.poll(2, TimeUnit.SECONDS) ?: throw IllegalStateException("no database connection free")
            idle.offer(waited)
        }
    }

    private fun discard(c: Connection) {
        runCatching { c.close() }
        synchronized(this) { open-- }
    }

    override fun close() { while (true) { (idle.poll() ?: break).close() } }
}

/**
 * Refuses a connection string that would leak or expose secrets (findings S-038, S-039): a password inside the URL (it
 * ends up in logs and process lists; use SMSGW_DATABASE_PASSWORD), and, for any host but this machine, anything less
 * than `sslmode=verify-full`, which encrypts and checks the server's certificate.
 */
internal fun checkUrl(url: String) {
    require(url.startsWith("jdbc:postgresql://")) { "the database URL must start with jdbc:postgresql://" }
    val rest = url.removePrefix("jdbc:postgresql://")
    val authority = rest.substringBefore('/').substringBefore('?')
    val query = rest.substringAfter('?', "")
    val params = query.split('&').filter { it.isNotEmpty() }.associate { it.substringBefore('=').lowercase() to it.substringAfter('=', "") }
    require(!authority.contains('@') && "password" !in params) { "don't put the password in the database URL; set SMSGW_DATABASE_PASSWORD" }
    val host = if (authority.startsWith("[")) authority.substringAfter('[').substringBefore(']') else authority.substringBefore(':')
    val local = host == "localhost" || host == "127.0.0.1" || host == "::1"
    require(local || params["sslmode"] == "verify-full") { "a remote database needs sslmode=verify-full in the URL" }
}
