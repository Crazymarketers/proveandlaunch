// Writes status changes to the database in small batches (messaging.gw_mark), so a busy gateway makes a few writes a
// second instead of one per message (the free database plan has few connections; sms/design/queuing.md, Durability).
package com.proveandlaunch.smsgateway.db

import com.proveandlaunch.smsgateway.StatusSink
import com.proveandlaunch.smsgateway.ops.AuditSink
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/**
 * Collects changes and flushes them every [intervalMs] or when [batch] are waiting. If a flush fails the changes are
 * kept and tried again (the database moves statuses forward only, so a repeat is harmless). The buffer is capped at
 * [maxBuffered]; past it the oldest changes are dropped and logged, because memory must stay bounded (finding S-019),
 * and a restart re-reads unfinished messages anyway.
 */
class StatusWriter(private val db: Db, private val audit: AuditSink, private val intervalMs: Long = 200, private val batch: Int = 500,
                   private val maxBuffered: Int = 50_000) : StatusSink, AutoCloseable {
    private data class Change(val id: Long, val status: String, val error: String?)
    private val pending = LinkedBlockingQueue<Change>(maxBuffered)
    @Volatile private var running = true
    private val thread = Thread.ofPlatform().daemon(true).name("smsgw-status-writer").start { loop() }

    override fun record(dbId: Long, status: String, errorCode: String?) {
        if (!pending.offer(Change(dbId, status, errorCode))) {
            pending.poll()
            pending.offer(Change(dbId, status, errorCode))
            audit.record("status.dropped", mapOf("reason" to "buffer full"))
        }
    }

    private fun loop() {
        val buf = ArrayList<Change>(batch)
        while (running || pending.isNotEmpty()) {
            val first = pending.poll(intervalMs, TimeUnit.MILLISECONDS) ?: continue
            buf.add(first)
            pending.drainTo(buf, batch - 1)
            try {
                flush(buf)
                buf.clear()
            } catch (e: Exception) {
                audit.record("status.flush_failed", mapOf("error" to e.javaClass.simpleName, "count" to buf.size))
                buf.forEach { pending.offer(it) }
                buf.clear()
                try { Thread.sleep(1_000) } catch (_: InterruptedException) { return }
            }
        }
    }

    private fun flush(list: List<Change>) {
        if (list.isEmpty()) return
        val json = jsonArray(list.map { linkedMapOf("id" to it.id, "status" to it.status, "error_code" to it.error) })
        db.use { c -> c.prepareStatement("select messaging.gw_mark(?::jsonb)").use { ps -> ps.setString(1, json); ps.executeQuery().close() } }
    }

    /** Stops after writing what is waiting (graceful stop). */
    override fun close() {
        running = false
        thread.join(5_000)
    }
}
