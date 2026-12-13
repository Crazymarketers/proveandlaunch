// Reads the messages due their one re-send from messaging.gw_resend_due (sms/design/routing-and-failover.md, Failover).
package com.proveandlaunch.smsgateway.db

import com.proveandlaunch.smsgateway.MessageClass
import com.proveandlaunch.smsgateway.billing.Money
import com.proveandlaunch.smsgateway.ops.AuditSink
import com.proveandlaunch.smsgateway.partners.DueResend
import com.proveandlaunch.smsgateway.partners.ResendSource
import com.proveandlaunch.smsgateway.queue.QueuedMessage
import com.proveandlaunch.smsgateway.text.Network
import com.proveandlaunch.smsgateway.text.SmsText

/**
 * Takes due re-sends and opens their texts. The database records each as taken before it is returned, so a text that
 * can't be opened (wrong key, a damaged row) is logged and left: that message keeps its first partner, and is never
 * offered again. On its own connection, so it never waits behind the accept path (finding S-041).
 */
class PgResend(private val db: Db, private val crypto: TenantCrypto, private val audit: AuditSink) : ResendSource {
    override fun stillDue(dbId: Long): Boolean = try {
        db.use { c -> c.prepareStatement("select messaging.gw_resend_still_due(?)").use { ps ->
            ps.queryTimeout = 5
            ps.setLong(1, dbId)
            ps.executeQuery().use { rs -> rs.next() && rs.getBoolean(1) } } }
    } catch (e: Exception) {
        // Unsure means don't: the first partner's report still decides the message.
        audit.record("resend.check_failed", mapOf("error" to e.javaClass.simpleName)); false
    }

    override fun due(limit: Int): List<DueResend> = db.use { c ->
        c.prepareStatement("select id, ref, tenant_id::text, door, coalesce(login_id, api_key_id)::text, sender, msisdn, country, network, class, wants_receipt, accepted_at, expires_at, text_enc, first_partner_id::text, first_partner_ref from messaging.gw_resend_due(?)").use { ps ->
            ps.queryTimeout = 10
            ps.setInt(1, limit)
            ps.executeQuery().use { rs ->
                buildList {
                    while (rs.next()) {
                        val ref = rs.getString(2); val tenant = rs.getString(3)
                        val text = try { crypto.decrypt(tenant, ref, rs.getString(14)) } catch (e: Exception) {
                            audit.record("resend.unreadable", mapOf("message" to ref)); continue
                        }
                        val cls = MessageClass.entries.first { classKey(it) == rs.getString(10) }
                        val network = Network.entries.firstOrNull { networkKey(it) == rs.getString(9) && it != Network.OTHER }
                        val accepted = rs.getTimestamp(12).toInstant()
                        // The charge was settled at acceptance; the copy here carries zero, like recovered messages.
                        val msg = QueuedMessage(ref, rs.getString(5) ?: "", tenant, cls, rs.getString(6), rs.getLong(7), rs.getString(8), network,
                            SmsText.fromString(text), Money(0, UCR), accepted, accepted,
                            // Receipts follow the message's own report, whichever partner sends it; none from the re-send itself.
                            wantsReceipt = false, dbId = rs.getLong(1), expiresAt = rs.getTimestamp(13).toInstant())
                        add(DueResend(msg, rs.getString(15), rs.getString(16)))
                    }
                }
            }
        }
    }
}
