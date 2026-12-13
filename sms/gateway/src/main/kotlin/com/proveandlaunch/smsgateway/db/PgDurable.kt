// The database side of sending: claiming a message before it leaves, and finding the messages the gateway should be
// holding but isn't (after a restart, after the super admin releases a held message, or after a save whose answer
// was lost). Findings S-031, S-032, S-033 and S-037.
package com.proveandlaunch.smsgateway.db

import com.proveandlaunch.smsgateway.Durable
import com.proveandlaunch.smsgateway.MessageClass
import com.proveandlaunch.smsgateway.reportWord
import com.proveandlaunch.smsgateway.billing.Money
import com.proveandlaunch.smsgateway.ops.AuditSink
import com.proveandlaunch.smsgateway.queue.QueuedMessage
import com.proveandlaunch.smsgateway.text.Network
import com.proveandlaunch.smsgateway.text.SmsText
import java.time.Clock
import java.time.Instant

/**
 * [claim] calls gw_claim, which moves queued to submitting and answers only for the one caller that moved it.
 * [scan] pages through gw_open (every page, no cap) and sorts each open message:
 * - `submitting` but not held here: caught mid-send by a crash, so it is marked unknown and never sent again;
 * - past its expiry: marked expired (charged at acceptance, refunds are manual);
 * - text that won't open: marked failed, and logged by its id;
 * - otherwise rebuilt and handed to the queue. When the queue is full the scan stops; the rest stay queued in the
 *   database for the next sweep, and the count is logged.
 */
class PgDurable(private val db: Db, private val crypto: TenantCrypto, private val status: StatusWriter, private val audit: AuditSink,
                private val clock: Clock) : Durable {

    override fun claim(dbId: Long): Boolean = db.use { c ->
        c.prepareStatement("select ? = any(messaging.gw_claim(array[?]::bigint[]))").use { ps ->
            ps.setLong(1, dbId); ps.setLong(2, dbId)
            ps.executeQuery().use { rs -> rs.next(); rs.getBoolean(1) }
        }
    }

    override fun scan(before: Instant?, known: (Long) -> Boolean, add: (QueuedMessage) -> Boolean): Int {
        var after = 0L
        var added = 0; var unknown = 0; var expired = 0; var unreadable = 0; var waiting = 0
        val now = clock.instant()
        pages@ while (true) {
            val page = db.use { c ->
                // Each door has exactly one owner id (an SMPP login, an API key or a web campaign), so this is never null.
                c.prepareStatement("select id, ref, tenant_id::text, door, coalesce(login_id, api_key_id, campaign_id)::text, sender, msisdn, country, network, class, status, wants_receipt, accepted_at, release_at, expires_at, text_enc from messaging.gw_open(?, 1000, ?)").use { ps ->
                    ps.setLong(1, after)
                    ps.setTimestamp(2, before?.let { java.sql.Timestamp.from(it) })
                    ps.executeQuery().use { rs -> buildList { while (rs.next()) add(Row(
                        rs.getLong(1), rs.getString(2), rs.getString(3), rs.getString(4), rs.getString(5), rs.getString(6), rs.getLong(7),
                        rs.getString(8), rs.getString(9), rs.getString(10), rs.getString(11), rs.getBoolean(12), rs.getTimestamp(13).toInstant(),
                        rs.getTimestamp(14).toInstant(), rs.getTimestamp(15).toInstant(), rs.getString(16))) } }
                }
            }
            if (page.isEmpty()) break
            for ((i, r) in page.withIndex()) {
                after = r.id
                if (known(r.id)) continue
                if (r.status == "submitting") { status.record(r.id, "unknown", "restart"); unknown++; continue }
                if (!now.isBefore(r.expiresAt)) { status.record(r.id, "expired", null); expired++; continue }
                val text = try { r.textEnc?.let { crypto.decrypt(r.tenantId, r.ref, it) } } catch (e: Exception) { null }
                if (text == null) {
                    audit.record("recovery.unreadable", mapOf("message" to r.ref))
                    status.record(r.id, "failed", "text_unreadable"); unreadable++
                    continue
                }
                val cls = MessageClass.entries.first { classKey(it) == r.cls }
                val network = Network.entries.firstOrNull { networkKey(it) == r.network && it != Network.OTHER }
                // The charge is settled in the database; the queue only shows it, so the copy here carries zero.
                val msg = QueuedMessage(r.ref, r.accountId, r.tenantId, cls, r.sender, r.msisdn, r.country, network, SmsText.fromString(text),
                    Money(0, UCR), r.acceptedAt, r.releaseAt,
                    // SMPP receipts go to the login's own connections; HTTP customers get theirs another way (step 6).
                    wantsReceipt = r.wantsReceipt && r.door == "smpp", dbId = r.id, expiresAt = r.expiresAt)
                if (!add(msg)) { waiting = page.size - i; break@pages }
                added++
            }
        }
        audit.record("recovery.scanned", mapOf("added" to added, "unknown" to unknown, "expired" to expired, "unreadable" to unreadable,
            "queue_full" to (waiting > 0), "sweep" to (before != null)))
        return added
    }

    override fun report(receipt: com.proveandlaunch.smsgateway.PartnerReceipt): com.proveandlaunch.smsgateway.ReportedMessage? = db.use { c ->
        c.prepareStatement("select message_id, ref, door, coalesce(login_id, api_key_id)::text, sender, msisdn, parts, accepted_at, wants_receipt, status from messaging.gw_report(?::uuid, ?, ?, ?)").use { ps ->
            ps.setString(1, receipt.partnerId)
            ps.setString(2, receipt.partnerRef)
            ps.setString(3, receipt.state.reportWord())
            // "dlr:" marks a network's delivery-report code, so it is never read as an SMPP status (gw_error_meaning).
            ps.setString(4, receipt.error.takeIf { it != 0 }?.let { "dlr:$it" })
            ps.executeQuery().use { rs ->
                if (!rs.next()) null else com.proveandlaunch.smsgateway.ReportedMessage(rs.getLong(1), rs.getString(2), rs.getString(4), rs.getString(3),
                    rs.getString(5), rs.getLong(6), rs.getInt(7), rs.getTimestamp(8).toInstant(), rs.getBoolean(9),
                    com.proveandlaunch.smsgateway.reportStateOf(rs.getString(10)))
            }
        }
    }

    private data class Row(val id: Long, val ref: String, val tenantId: String, val door: String, val accountId: String, val sender: String,
        val msisdn: Long, val country: String, val network: String, val cls: String, val status: String, val wantsReceipt: Boolean,
        val acceptedAt: Instant, val releaseAt: Instant, val expiresAt: Instant, val textEnc: String?)
}
