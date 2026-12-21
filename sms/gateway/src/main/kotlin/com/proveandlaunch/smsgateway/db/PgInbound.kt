package com.proveandlaunch.smsgateway.db

import com.proveandlaunch.smsgateway.AutoReply
import com.proveandlaunch.smsgateway.PartnerInbound
import com.proveandlaunch.smsgateway.ops.AuditSink
import java.sql.SQLException
import java.util.HexFormat
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/**
 * Stores replies from phones (MO) through messaging.gw_inbound, which decides whose each reply is, then seals the text
 * with that business's key (ref "inbound:<id>", as modules/messaging listReplies reads it) and saves it with
 * gw_inbound_text. A reply that is nobody's keeps no text. Its own connection, so replies never wait behind the accept
 * path (the S-041 lesson).
 *
 * Errors (finding S-091): only a lost connection, a timeout or a conflict is worth a resend, so only those throw (the
 * partner is told to send again); a reply the database refuses for good (an address it can't read, a partner it
 * doesn't know) is logged and acknowledged, or the partner would send it forever. A resend that does reach the
 * database is recognised by its keyed fingerprint and returns the first row, so it never makes a second one.
 *
 * A HELP or STOP may be due an automatic answer (migration 0109, IND-024): [save] asks gw_auto_reply, which decides
 * and marks it answered at most once, and returns it for the caller to send. Asking never makes the reply fail.
 */
class PgInbound(private val db: Db, private val crypto: TenantCrypto, private val audit: AuditSink, dedupeKey: ByteArray) {
    private val dedupeKey = SecretKeySpec(dedupeKey.copyOf(), "HmacSHA256")

    /** Stores [m]; returns the automatic answer to send back, when one is due. */
    fun save(m: PartnerInbound): AutoReply? {
        val stored = try {
            db.use { c ->
                c.prepareStatement("select id, tenant_id::text, wants_text from messaging.gw_inbound(?::uuid, ?, ?, ?, ?)").use { ps ->
                    ps.queryTimeout = 10
                    ps.setString(1, m.partnerId); ps.setString(2, m.to); ps.setString(3, m.from); ps.setString(4, keyword(m.text)); ps.setString(5, dedupe(m))
                    ps.executeQuery().use { rs -> if (rs.next()) Triple(rs.getLong(1), rs.getString(2), rs.getBoolean(3)) else null }
                }
            }
        } catch (e: SQLException) {
            if (transient(e)) throw e
            audit.record("inbound.refused", mapOf("partner" to m.partnerId, "state" to (e.sqlState ?: "")))
            return null
        }
        // No row: past the daily cap of replies that are nobody's (S-090).
        if (stored == null) { audit.record("inbound.capped", mapOf("partner" to m.partnerId)); return null }
        val (id, tenant, wantsText) = stored
        audit.record("inbound.stored", mapOf("partner" to m.partnerId, "matched" to (tenant != null)))
        if (tenant == null) return null
        if (wantsText && m.text.isNotEmpty()) saveText(m, id, tenant)
        return if (keyword(m.text) in setOf("help", "stop")) autoReply(m, id) else null
    }

    private fun saveText(m: PartnerInbound, id: Long, tenant: String) {
        try {
            val sealed = crypto.encrypt(tenant, "inbound:$id", m.text)
            db.use { c -> c.prepareStatement("select messaging.gw_inbound_text(?, ?)").use { ps -> ps.queryTimeout = 10; ps.setLong(1, id); ps.setString(2, sealed); ps.execute() } }
        } catch (e: Exception) {
            // The reply is already counted; a resend would only find it again (dedupe), so this is logged, not thrown.
            audit.record("inbound.text_failed", mapOf("partner" to m.partnerId, "error" to e.javaClass.simpleName))
        }
    }

    /** The answer gw_auto_reply says is due, or null. A failure is logged: the reply itself is already stored. */
    private fun autoReply(m: PartnerInbound, id: Long): AutoReply? = try {
        db.use { c ->
            c.prepareStatement("select partner_id::text, sender, msisdn, country, body from messaging.gw_auto_reply(?, ?)").use { ps ->
                // The phone's own country, from its calling code: the database answers only within the number's country (S-362).
                // A national number (leading 0) is local to the network that delivered it; gw_inbound takes those only
                // for Nigerian numbers.
                val phone = if (m.from.startsWith("0")) "NG" else m.from.toLongOrNull()?.let { com.proveandlaunch.smsgateway.text.Countries.of(it)?.iso }
                ps.queryTimeout = 10; ps.setLong(1, id); ps.setString(2, phone)
                ps.executeQuery().use { rs -> if (rs.next()) AutoReply(rs.getString(1), rs.getString(2), rs.getString(3).toLong(), rs.getString(4), rs.getString(5)) else null }
            }
        }
    } catch (e: Exception) {
        audit.record("inbound.auto_reply_failed", mapOf("partner" to m.partnerId, "error" to e.javaClass.simpleName)); null
    }

    /** Keyed (so it says nothing about the text), over everything that makes the reply this reply. */
    private fun dedupe(m: PartnerInbound): String {
        val mac = Mac.getInstance("HmacSHA256").apply { init(dedupeKey) }
        for (part in listOf(m.partnerId, m.to, m.from, m.text)) { mac.update(part.toByteArray(Charsets.UTF_8)); mac.update(0) }
        return HexFormat.of().formatHex(mac.doFinal())
    }

    companion object {
        // The same words as the app's texting module (modules/integrations/texting.ts): the whole reply is the word.
        private val STOP = Regex("^\\s*(stop|stopall|unsubscribe|cancel|end|quit|revoke|opt[\\s-]?out)\\s*[.!]?\\s*$", RegexOption.IGNORE_CASE)
        private val START = Regex("^\\s*(start|unstop|yes)\\s*[.!]?\\s*$", RegexOption.IGNORE_CASE)
        private val HELP = Regex("^\\s*(help|info)\\s*[.!?]?\\s*$", RegexOption.IGNORE_CASE)

        /** STOP, START or HELP when the whole reply is one of those words, else null. */
        fun keyword(text: String): String? = when {
            STOP.matches(text) -> "stop"
            START.matches(text) -> "start"
            HELP.matches(text) -> "help"
            else -> null
        }

        /** Worth a resend: a lost or refused connection (08), a timeout or cancel (57014), a conflict (40). */
        fun transient(e: SQLException): Boolean {
            val st = e.sqlState ?: return true
            return st.startsWith("08") || st == "57014" || st.startsWith("40") || st.startsWith("53")
        }
    }
}
