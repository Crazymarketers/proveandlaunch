// After a restart: puts every accepted, unfinished message back in the queue, so nothing paid for is lost.
package com.proveandlaunch.smsgateway.db

import com.proveandlaunch.smsgateway.MessageClass
import com.proveandlaunch.smsgateway.billing.Money
import com.proveandlaunch.smsgateway.ops.AuditSink
import com.proveandlaunch.smsgateway.queue.QueuedMessage
import com.proveandlaunch.smsgateway.text.Network
import com.proveandlaunch.smsgateway.text.SmsText

/**
 * Reads unfinished messages (messaging.gw_open, oldest first, in pages) and rebuilds them for the queue.
 *
 * A message that was `submitting` when the gateway stopped may or may not have reached a partner. It is never sent
 * again by itself (that could send twice); it is marked `unknown` for the partner's report to settle
 * (sms/guidelines/reliability.md). A text that can't be opened is logged and marked failed rather than sent garbled.
 */
class Recovery(private val db: Db, private val crypto: TenantCrypto, private val status: StatusWriter, private val audit: AuditSink) {
    fun load(maxMessages: Int): List<QueuedMessage> {
        val out = ArrayList<QueuedMessage>()
        var after = 0L
        while (out.size < maxMessages) {
            val page = db.use { c ->
                c.prepareStatement("select id, ref, tenant_id::text, coalesce(login_id, api_key_id)::text, sender, msisdn, country, network, class, parts, status, release_at, expires_at, text_enc from messaging.gw_open(?, 1000)").use { ps ->
                    ps.setLong(1, after)
                    ps.executeQuery().use { rs -> buildList { while (rs.next()) add(Row(
                        rs.getLong(1), rs.getString(2), rs.getString(3), rs.getString(4), rs.getString(5), rs.getLong(6), rs.getString(7),
                        rs.getString(8), rs.getString(9), rs.getInt(10), rs.getString(11), rs.getTimestamp(12).toInstant(),
                        rs.getTimestamp(13).toInstant(), rs.getString(14))) } }
                }
            }
            if (page.isEmpty()) break
            for (r in page) {
                after = r.id
                if (r.status == "submitting") { status.record(r.id, "unknown", "restart"); continue }
                val text = try { r.textEnc?.let { crypto.decrypt(r.tenantId, r.ref, it) } } catch (e: Exception) { null }
                if (text == null) {
                    audit.record("recovery.unreadable", mapOf("message" to r.ref))
                    status.record(r.id, "failed", "text_unreadable")
                    continue
                }
                val cls = MessageClass.entries.first { classKey(it) == r.cls }
                val network = Network.entries.firstOrNull { networkKey(it) == r.network && it != Network.OTHER }
                val msg = SmsText.fromString(text)
                // A message's charge is settled in the database; the queue only needs it for display, so the
                // recovered copy carries zero rather than re-reading money it doesn't use.
                out += QueuedMessage(r.ref, r.accountId, r.tenantId, cls, r.sender, r.msisdn, r.country, network, msg, Money(0, UCR),
                    r.releaseAt, r.releaseAt, wantsReceipt = true, dbId = r.id, expiresAt = r.expiresAt)
                if (out.size >= maxMessages) break
            }
        }
        audit.record("recovery.loaded", mapOf("count" to out.size))
        return out
    }

    private data class Row(val id: Long, val ref: String, val tenantId: String, val accountId: String, val sender: String, val msisdn: Long,
        val country: String, val network: String, val cls: String, val parts: Int, val status: String, val releaseAt: java.time.Instant,
        val expiresAt: java.time.Instant, val textEnc: String?)
}
