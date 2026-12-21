// Writes status changes to the database in small batches (messaging.gw_mark), so a busy gateway makes a few writes a
// second instead of one per message (the free database plan has few connections; sms/design/queuing.md, Durability).
package com.proveandlaunch.smsgateway.db

import com.proveandlaunch.smsgateway.StatusSink
import com.proveandlaunch.smsgateway.ops.AuditSink
import java.sql.SQLException
import java.util.concurrent.LinkedBlockingDeque
import java.util.concurrent.TimeUnit

/**
 * Collects changes and flushes them every [intervalMs] or when [batch] are waiting, on its own connection pool so a
 * busy accept path can't starve it (finding S-041). Finding S-036:
 * - When [maxBuffered] changes are waiting, [record] waits for room (slowing the sender) instead of dropping one;
 *   only after 5 seconds is a change given up, and then the message's id is logged.
 * - If the database is unreachable, the whole batch is kept, in order, and tried again a second later.
 * - If the database refuses the batch (one bad item), it is split and each change written alone; a change still
 *   refused is logged with its message id and skipped, so one bad item never blocks the rest.
 * - [close] writes everything still waiting before it returns, and logs how many it couldn't.
 */
class StatusWriter(private val db: Db, private val audit: AuditSink, private val intervalMs: Long = 200, private val batch: Int = 500,
                   maxBuffered: Int = 50_000) : StatusSink, AutoCloseable {
    private data class Change(val id: Long, val status: String, val error: String?, val partnerId: String? = null,
                              val partnerRef: String? = null, val cost: Long? = null, val currency: String? = null)
    private val pending = LinkedBlockingDeque<Change>(maxBuffered)
    @Volatile private var running = true
    private val thread = Thread.ofPlatform().daemon(true).name("smsgw-status-writer").start { loop() }

    override fun record(dbId: Long, status: String, errorCode: String?) = put(Change(dbId, status, errorCode))

    override fun recordSubmitted(dbId: Long, partnerId: String, partnerRef: String, cost: Long?, currency: String?) =
        put(Change(dbId, "submitted", null, partnerId, partnerRef, cost, currency))

    private fun put(c: Change) {
        if (!pending.offer(c, 5, TimeUnit.SECONDS))
            audit.record("status.dropped", mapOf("message_id" to c.id, "status" to c.status, "reason" to "buffer full"))
    }

    private fun loop() {
        val buf = ArrayList<Change>(batch)
        while (running) {
            val first = try { pending.poll(intervalMs, TimeUnit.MILLISECONDS) } catch (e: InterruptedException) { break } ?: continue
            buf.add(first)
            pending.drainTo(buf, batch - 1)
            if (!write(buf)) {
                // Unreachable: put them back at the front, in order, and wait a moment.
                for (c in buf.asReversed()) pending.offerFirst(c)
                buf.clear()
                try { Thread.sleep(1_000) } catch (_: InterruptedException) { break }
                continue
            }
            buf.clear()
        }
    }

    /** Writes [list]; false only when the database couldn't be reached (the caller keeps the changes). */
    private fun write(list: List<Change>): Boolean {
        if (list.isEmpty()) return true
        try { flush(list); return true } catch (e: SQLException) {
            if (isConnectionProblem(e)) { audit.record("status.flush_failed", mapOf("error" to e.javaClass.simpleName, "count" to list.size)); return false }
        }
        // Refused: write one at a time so a single bad change can't hold back the rest.
        for (c in list) try { flush(listOf(c)) } catch (e: SQLException) {
            if (isConnectionProblem(e)) return false.also { audit.record("status.flush_failed", mapOf("error" to e.javaClass.simpleName)) }
            audit.record("status.refused", mapOf("message_id" to c.id, "status" to c.status, "error" to (e.sqlState ?: "unknown")))
        }
        return true
    }

    /** SQLSTATE class 08 is a connection problem; a raise from gw_mark (P0001) or a bad value is the item's fault. */
    private fun isConnectionProblem(e: SQLException) = e.sqlState?.startsWith("08") ?: true

    private fun flush(list: List<Change>) {
        val json = jsonArray(list.map { c ->
            linkedMapOf<String, Any?>("id" to c.id, "status" to c.status, "error_code" to c.error).apply {
                // gw_mark validates the partner (active or demoted) and freezes its id once set (finding S-030).
                if (c.partnerId != null) { put("partner_id", c.partnerId); put("partner_ref", c.partnerRef); put("cost_milli_minor", c.cost); put("cost_currency", c.currency) }
            }
        })
        db.use { c -> c.prepareStatement("select messaging.gw_mark(?::jsonb)").use { ps -> ps.setString(1, json); ps.executeQuery().close() } }
    }

    /** Graceful stop: stops the timer, then writes everything still waiting, here and now. */
    override fun close() {
        running = false
        thread.interrupt()
        thread.join(5_000)
        val rest = ArrayList<Change>()
        pending.drainTo(rest)
        var lost = 0
        for (chunk in rest.chunked(batch)) if (!write(chunk)) lost += chunk.size
        if (lost > 0) audit.record("status.lost_at_shutdown", mapOf("count" to lost))
    }
}
