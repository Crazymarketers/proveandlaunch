// Partners, routes and partner costs from the database (messaging.gw_config), and each partner's password
// (messaging.gw_partner_secret, encrypted with SMS_PARTNER_KEY and bound to the partner's id).
package com.proveandlaunch.smsgateway.db

import com.proveandlaunch.smsgateway.partners.Partner
import com.proveandlaunch.smsgateway.partners.PartnerPrice
import com.proveandlaunch.smsgateway.partners.PartnerSource
import com.proveandlaunch.smsgateway.partners.Route
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/** Reads with SQL that flattens gw_config's JSON, so the gateway needs no JSON library. */
class PgPartnerSource(private val db: Db, partnerKey: ByteArray) : PartnerSource {
    private val key = SecretKeySpec(partnerKey.copyOf().also { require(it.size == 32) { "the partner key must be 32 bytes" } }, "AES")

    override fun load(): Triple<List<Partner>, List<Route>, List<PartnerPrice>> = db.use { c ->
        val partners = c.prepareStatement("""select e->>'id', e->>'name', e->>'host', (e->>'port')::int, (e->>'tls')::boolean, coalesce(e->>'system_id',''),
            (e->>'binds')::int, (e->>'tps')::int, (e->>'window')::int, e->>'currency', e->>'status',
            coalesce((e->>'private_link')::boolean, false), coalesce(e->>'id_format', 'same'), coalesce(e->>'version', ''),
            coalesce((e->>'trickle')::boolean, false), e->>'kind', (e->'http')::text
            from jsonb_array_elements(messaging.gw_config()->'partners') e where e->>'kind' in ('smpp', 'http')""").use { ps ->
            ps.executeQuery().use { rs -> buildList { while (rs.next()) add(Partner(rs.getString(1), rs.getString(2), rs.getString(3), rs.getInt(4),
                rs.getBoolean(5), rs.getString(6), rs.getInt(7), rs.getInt(8), rs.getInt(9), rs.getString(10), rs.getString(11),
                rs.getBoolean(12), rs.getString(13), rs.getString(14), rs.getBoolean(15), rs.getString(16),
                rs.getString(17)?.takeIf { it != "null" })) } }
        }
        val routes = c.prepareStatement("""select e->>'tenant', e->>'country', e->>'network', e->>'class',
            array(select jsonb_array_elements_text(e->'partners')) from jsonb_array_elements(messaging.gw_config()->'routes') e""").use { ps ->
            ps.executeQuery().use { rs -> buildList { while (rs.next()) {
                @Suppress("UNCHECKED_CAST")
                add(Route(rs.getString(1), rs.getString(2), rs.getString(3), rs.getString(4), (rs.getArray(5).array as Array<String>).toList()))
            } } }
        }
        val prices = c.prepareStatement("""select e->>'partner', e->>'country', e->>'network', e->>'class', (e->>'cost')::bigint
            from jsonb_array_elements(messaging.gw_config()->'partner_prices') e""").use { ps ->
            ps.executeQuery().use { rs -> buildList { while (rs.next()) add(PartnerPrice(rs.getString(1), rs.getString(2), rs.getString(3), rs.getString(4), rs.getLong(5))) } }
        }
        Triple(partners, routes, prices)
    }

    /** Opens the password the app stored (shared/security/crypto.ts encryptSecret, aad "sms-partner:<id>"). */
    override fun password(partnerId: String): String? {
        val enc = db.use { c -> c.prepareStatement("select messaging.gw_partner_secret(?::uuid)").use { ps ->
            ps.setString(1, partnerId); ps.executeQuery().use { rs -> if (rs.next()) rs.getString(1) else null } } } ?: return null
        return openSecret(key, enc, "sms-partner:$partnerId")
    }

    companion object {
        /** AES-256-GCM `v1.<iv>.<ciphertext>.<tag>` (base64url), as encryptSecret writes it. Throws on a wrong key or id. */
        fun openSecret(key: SecretKeySpec, enc: String, aad: String): String {
            val p = enc.split('.')
            require(p.size == 4 && p[0] == "v1") { "unrecognised secret format" }
            val d = Base64.getUrlDecoder()
            val c = Cipher.getInstance("AES/GCM/NoPadding").apply {
                init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, d.decode(p[1])))
                updateAAD(aad.toByteArray())
            }
            return String(c.doFinal(d.decode(p[2]) + d.decode(p[3])), Charsets.UTF_8)
        }
    }
}

/**
 * Reports the partners' binds to messaging.gw_partner_status every 30 seconds (step 8): the scheduled jobs alert the
 * super admin when a partner has been down for over a minute, or when these reports stop.
 */
class PgPartnerStatus(private val db: Db) {
    /**
     * Sends one report. Ids that aren't uuids are left out (they come from the database, so this only guards the JSON
     * built by hand below); at most 500 a call, the database's limit; 10 seconds at most, so a slow database never
     * leaves this thread stuck (S-085).
     */
    fun report(rows: List<com.proveandlaunch.smsgateway.partners.PartnerBinds>) {
        val ok = rows.filter { UUID.matches(it.partnerId) }
        for (chunk in ok.chunked(500)) {
            val json = chunk.joinToString(",", "[", "]") { """{"partner_id":"${it.partnerId}","binds":${it.binds},"binds_up":${it.up}}""" }
            db.use { c -> c.prepareStatement("select messaging.gw_partner_status(?::jsonb)").use { ps -> ps.queryTimeout = 10; ps.setString(1, json); ps.execute() } }
        }
    }

    private companion object { val UUID = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$") }
}
