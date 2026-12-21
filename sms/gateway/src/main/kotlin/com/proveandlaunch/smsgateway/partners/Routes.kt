// The partners we send through and the order we try them in (sms/design/routing-and-failover.md). Loaded from the
// database (messaging.gw_config) and swapped whole when the super admin changes something.
package com.proveandlaunch.smsgateway.partners

/** A partner as the gateway uses it. The password is held only in its connection (PartnerLink, HttpPartnerLink), never here. */
data class Partner(
    val id: String,
    val name: String,
    val host: String,
    val port: Int,
    val tls: Boolean,
    val systemId: String,
    val binds: Int,
    val tps: Int,
    val window: Int,
    val currency: String,
    /** active, or demoted (still used, but after every healthy partner on a route). Paused partners are not loaded. */
    val status: String,
    /** Reached over a private line instead of TLS: only then may its address be private (finding S-044). */
    val privateLink: Boolean = false,
    /** How its report ids relate to its submit ids: same, dec_to_hex or hex_to_dec (finding S-042). */
    val idFormat: String = "same",
    /** Changes when the partner or its password changes, so a rotated password rebinds (finding S-049). */
    val version: String = "",
    /** Demoted automatically, so it gets the recovery trickle; false when demoted by hand (finding S-105). */
    val trickle: Boolean = false,
    /** smpp, or http for a partner that only offers an HTTP API (migration 0107). */
    val kind: String = "smpp",
    /** The HTTP partner's profile as JSON (HttpProfile); null for SMPP partners. */
    val httpProfile: String? = null,
)

/** An ordered partner list for country + network + class ('*' = any), for everyone or one business. */
data class Route(val tenantId: String?, val country: String, val network: String, val cls: String, val partners: List<String>)

/** What a partner charges us per part, in thousandths of its currency's minor unit. */
data class PartnerPrice(val partnerId: String, val country: String, val network: String, val cls: String, val cost: Long)

/**
 * Chooses the partners for a message, best first:
 * 1. the business's own route, then the platform's, most specific first (exact network and class before '*');
 * 2. if no route is set, any loaded partner that has a cost for the country, cheapest first (the built-in fallback);
 * 3. demoted partners move to the end of the list, so they are used only when nothing healthy is left;
 * 4. except for a small share of marketing messages ([TRICKLE_PCT]), which try the demoted partners first, so their
 *    hourly figures show when they recover (design "Recovery trickle"). Never OTP or transactional messages: a bank
 *    alert or a sign-in code is not a test.
 * [trickle] decides each time whether this message is in that share; tests pass a fixed answer.
 */
class RouteTable(
    partners: List<Partner>,
    private val routes: List<Route>,
    private val prices: List<PartnerPrice>,
    private val trickle: () -> Boolean = { java.util.concurrent.ThreadLocalRandom.current().nextInt(100) < TRICKLE_PCT },
) {
    val partners: Map<String, Partner> = partners.associateBy { it.id }

    fun candidates(tenantId: String, country: String, network: String, cls: String): List<Partner> {
        val listed = sequence {
            for (t in listOf(tenantId, null)) for (n in listOf(network, "*")) for (c in listOf(cls, "*"))
                routes.firstOrNull { it.tenantId == t && it.country == country && it.network == n && it.cls == c }?.let { yield(it) }
        }.firstOrNull()?.partners?.mapNotNull { partners[it] }
        val chosen = listed ?: partners.values.filter { cost(it.id, country, network, cls) != null }
            .sortedBy { cost(it.id, country, network, cls) }
        val (demoted, healthy) = chosen.partition { it.status == "demoted" }
        // Only partners demoted automatically are tried first; one demoted by hand stays last for every message (S-105).
        val (trickled, kept) = demoted.partition { it.trickle }
        return if (trickled.isNotEmpty() && healthy.isNotEmpty() && cls == "marketing" && trickle()) trickled + healthy + kept else healthy + demoted
    }

    /** The partner's cost per part for this destination, most specific price first; null if it has none. */
    fun cost(partnerId: String, country: String, network: String, cls: String): Long? {
        for (n in listOf(network, "*")) for (c in listOf(cls, "*"))
            prices.firstOrNull { it.partnerId == partnerId && it.country == country && it.network == n && it.cls == c }?.let { return it.cost }
        return null
    }

    companion object {
        /** Percent of marketing messages a demoted partner still gets first (sms/design/routing-and-failover.md). */
        const val TRICKLE_PCT = 5
    }
}
