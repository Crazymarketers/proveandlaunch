// Keeps one connection per active partner (SMPP binds or an HTTP API), in step with the database: new partners bind, paused ones unbind, a
// changed one rebinds. Reloaded every minute with the rest of the gateway's configuration.
package com.proveandlaunch.smsgateway.partners

import com.proveandlaunch.smsgateway.PartnerReceipt
import com.proveandlaunch.smsgateway.ops.AuditSink
import java.time.Clock
import java.util.concurrent.ConcurrentHashMap
import javax.net.ssl.SSLContext

/** Where the pool gets partners, routes, costs and each partner's password. */
interface PartnerSource {
    fun load(): Triple<List<Partner>, List<Route>, List<PartnerPrice>>
    fun password(partnerId: String): String?
}

/**
 * [allowPrivate] lets partners on loopback and other local addresses through; only local development and tests set
 * it. Otherwise a partner host must resolve to a public address, or a private one when the partner is marked as
 * reached over a private line (PartnerAddress; checked again at every connect). [requireSecure] (production) refuses
 * a partner with neither TLS nor a private line, so passwords, numbers and texts never cross the internet in the
 * clear and nobody on the path can forge reports (finding S-044).
 */
class PartnerPool(
    private val source: PartnerSource,
    private val onReceipt: (PartnerReceipt) -> Unit,
    private val audit: AuditSink,
    private val clock: Clock,
    private val allowPrivate: Boolean = false,
    private val tls: SSLContext = SSLContext.getDefault(),
    private val requireSecure: Boolean = false,
    /** Replies from phones, from every partner (db/PgInbound in production). */
    private val onInbound: (com.proveandlaunch.smsgateway.PartnerInbound) -> Unit = {},
    /** The report address for an HTTP partner (PartnerReportTokens.url), or null when we have no public address. */
    private val reportUrl: (String) -> String? = { null },
) : AutoCloseable {
    private val links = ConcurrentHashMap<String, PartnerConnection>()
    @Volatile private var current = RouteTable(emptyList(), emptyList(), emptyList())
    // Every partner read at the last reload, refused ones included, so status() reports a refused partner as 0 up and
    // the down alert reaches a person rather than the partner going quiet (S-083).
    @Volatile private var loaded: List<Partner> = emptyList()

    fun table(): RouteTable = current

    /**
     * Every loaded partner's binds as wanted and as up now, for messaging.gw_partner_status. A partner with no link
     * (refused for its address or missing TLS, a password that can't be opened, a login too long) reports 0 up, so
     * the super admin is told it is down (S-083).
     */
    fun status(): List<PartnerBinds> = loaded.map { p ->
        val up = links[p.id]?.bindsUp() ?: 0
        PartnerBinds(p.id, maxOf(p.binds, up), up)
    }
    fun link(partnerId: String): PartnerConnection? = links[partnerId]

    /** The same, by its own name where the caller wants the connection itself (report intake). */
    fun connection(partnerId: String): PartnerConnection? = links[partnerId]

    /** Reads the database and brings the links in line. A failed read keeps everything as it was. */
    @Synchronized fun reload() {
        val (partners, routes, prices) = source.load()
        loaded = partners
        val usable = partners.filter { p ->
            val reason = when {
                requireSecure && !p.tls && !p.privateLink -> "neither TLS nor a private line"
                !usableHost(p) -> "address not allowed"
                else -> null
            }
            if (reason != null) audit.record("partner.refused", mapOf("partner" to p.id, "reason" to reason))
            reason == null
        }
        val wanted = usable.associateBy { it.id }
        // A change of status alone (demoted, or back to active) changes only the order, never the binds: comparing
        // without it keeps an automatic demotion from dropping and rebinding a partner's connections.
        for ((id, link) in links) if (wanted[id]?.copy(status = link.partner.status) != link.partner) {
            link.close(); links.remove(id); audit.record("partner.closed", mapOf("partner" to id))
        }
        for (p in usable) if (!links.containsKey(p.id)) {
            // One partner whose password can't be opened (wrong key, a copied row) is skipped, never the whole reload.
            val pw = try { source.password(p.id) } catch (e: Exception) {
                audit.record("partner.refused", mapOf("partner" to p.id, "reason" to "password can't be opened")); continue
            }
            if (pw == null) { audit.record("partner.refused", mapOf("partner" to p.id, "reason" to "no password")); continue }
            if (p.kind == "http") {
                // A profile we can't read leaves this partner out, with the reason, never the whole reload.
                val profile = try { HttpProfile.parse(p.httpProfile ?: "") } catch (e: Exception) {
                    audit.record("partner.refused", mapOf("partner" to p.id, "reason" to "HTTP profile: ${e.message ?: "unreadable"}")); continue
                }
                links[p.id] = HttpPartnerLink(p, profile, pw, audit, clock, reportUrl(p.id), if (p.tls) tls else null, allowLocal = allowPrivate)
                continue
            }
            // SMPP 3.4 caps the password at 8 characters (9 bytes with the ending zero); jSMPP would fail every bind.
            if (pw.length > 8 || p.systemId.length > 15) { audit.record("partner.refused", mapOf("partner" to p.id, "reason" to "login too long for SMPP")); continue }
            links[p.id] = PartnerLink(p, pw, onReceipt, audit, clock, if (p.tls) tls else null, allowLocal = allowPrivate, onInbound = onInbound).start()
        }
        current = RouteTable(usable, routes, prices)
    }

    /** A first check at load; the link checks again at every connect, on the address it really uses. */
    private fun usableHost(p: Partner): Boolean = try {
        PartnerAddress.resolve(p.host, allowPrivate, p.privateLink); true
    } catch (e: Exception) { false } // Unresolvable or not allowed now: left out until a later reload.

    override fun close() { links.values.forEach { it.close() }; links.clear() }
}

/** One partner's binds: how many it should have and how many are up. */
data class PartnerBinds(val partnerId: String, val binds: Int, val up: Int)
