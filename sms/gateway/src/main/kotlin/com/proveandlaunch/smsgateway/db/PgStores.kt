// The gateway's production stores: logins, prices, saving and charging, and status changes, all through the
// messaging.gw_* functions (migration 0085). The gateway's database role can do nothing else.
package com.proveandlaunch.smsgateway.db

import com.proveandlaunch.smsgateway.AccountStore
import com.proveandlaunch.smsgateway.MessageClass
import com.proveandlaunch.smsgateway.SmppAccount
import com.proveandlaunch.smsgateway.SmppStatus
import com.proveandlaunch.smsgateway.accept.Draft
import com.proveandlaunch.smsgateway.accept.MessageStore
import com.proveandlaunch.smsgateway.accept.SaveResult
import com.proveandlaunch.smsgateway.auth.IpAllowList
import com.proveandlaunch.smsgateway.billing.Money
import com.proveandlaunch.smsgateway.billing.PriceBook
import com.proveandlaunch.smsgateway.text.Network
import com.proveandlaunch.smsgateway.text.SmsAlphabet
import java.net.InetAddress
import java.time.Clock
import java.time.Duration
import java.sql.SQLException
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap

/** Micro-credits: prices and charges in production are in µcr (1 credit = 1,000,000; sms/design/money.md). */
const val UCR = "UCR"

/** The database's key for a network (messaging.rate_cards.network). Anything we can't name prices as "other". */
fun networkKey(n: Network?): String = when (n) {
    Network.MTN -> "mtn"; Network.AIRTEL -> "airtel"; Network.GLO -> "glo"; Network.NINE_MOBILE -> "9mobile"
    Network.OTHER, null -> "other"
}

/** The database's word for a class. */
fun classKey(c: MessageClass): String = when (c) {
    MessageClass.OTP -> "otp"; MessageClass.TRANSACTIONAL -> "transactional"; MessageClass.MARKETING -> "marketing"
}

/**
 * Logins from messaging.gw_login, cached for [ttl] so a busy client's rebinds don't each cost a database call. A
 * change made on the console (lock, new password, new addresses) is therefore seen within [ttl]. Unknown system ids
 * are not cached, so a new login works at once; the bind guard limits how often strangers can ask.
 */
/** A person's SMS username as migration 0106 allows it (lower case; SMPP's 15 characters). */
internal val USERNAME = Regex("^[a-z0-9][a-z0-9._-]{3,14}$")

class PgAccountStore(private val db: Db, private val clock: Clock, private val ttl: Duration = Duration.ofSeconds(30), private val maxQueued: Int = 10_000,
                     private val staleFor: Duration = Duration.ofMinutes(10)) : AccountStore {
    private data class Cached(val account: SmppAccount?, val at: Instant)
    private val cache = ConcurrentHashMap<String, Cached>()
    @Volatile private var ranges: Pair<List<IpAllowList>, Instant>? = null

    override fun findBySystemId(systemId: String): SmppAccount? {
        // system_id is case-sensitive in SMPP; ours are lower-case, so anything else is simply unknown. A person's SMS
        // username may also hold dots, dashes and underscores (migration 0106).
        if (!systemId.matches(USERNAME)) return null
        val now = clock.instant()
        cache[systemId]?.takeIf { it.at.plus(ttl).isAfter(now) }?.let { return it.account }
        val account = db.use { c ->
            c.prepareStatement("select login_id::text, tenant_id::text, password_hash, allowed_cidrs, tps, max_binds, classes, status, can_text, senders, smpp_on, api_on, http_any from messaging.gw_login(?)").use { ps ->
                ps.setString(1, systemId)
                ps.executeQuery().use { rs ->
                    if (!rs.next()) null else {
                        @Suppress("UNCHECKED_CAST")
                        val classes = (rs.getArray("classes").array as Array<String>).mapNotNull { k -> MessageClass.entries.firstOrNull { classKey(it) == k } }.toSet()
                        @Suppress("UNCHECKED_CAST")
                        val cidrs = (rs.getArray("allowed_cidrs").array as Array<String>).toList()
                        @Suppress("UNCHECKED_CAST")
                        val senders = (rs.getArray("senders").array as Array<String>).toSet()
                        val tps = rs.getInt("tps")
                        SmppAccount(
                            id = rs.getString("login_id"), tenantId = rs.getString("tenant_id"), systemId = systemId,
                            passwordHash = rs.getString("password_hash"), allowedIps = IpAllowList.parse(cidrs),
                            maxBinds = rs.getInt("max_binds"), tps = tps.toDouble(), burst = tps.coerceAtLeast(1), senders = senders,
                            countries = null, classes = classes,
                            defaultClass = if (MessageClass.TRANSACTIONAL in classes) MessageClass.TRANSACTIONAL else classes.firstOrNull() ?: MessageClass.TRANSACTIONAL,
                            currency = UCR, maxQueued = maxQueued,
                            // A locked or disabled login, or a business with SMS off, gets the same answer as a wrong password.
                            // (Over HTTP, a right password to a switched-off sign-in is told so: HttpApi.signIn.)
                            active = rs.getString("status") == "active" && rs.getBoolean("can_text"),
                            smppOn = rs.getBoolean("smpp_on"), apiOn = rs.getBoolean("api_on"), anyAddress = rs.getBoolean("http_any"),
                        )
                    }
                }
            }
        }
        if (account != null) cache[systemId] = Cached(account, now) else cache.remove(systemId)
        return account
    }

    override fun anyLoginAllows(address: InetAddress): Boolean {
        val now = clock.instant()
        val cur = ranges
        val lists = if (cur != null && cur.second.plus(ttl).isAfter(now)) cur.first else try {
            val fresh = db.use { c -> c.prepareStatement("select r from messaging.gw_allowed_ranges() r").use { ps ->
                ps.executeQuery().use { rs -> buildList { while (rs.next()) add(IpAllowList.parse(listOf(rs.getString(1)))) } } } }
            ranges = fresh to now
            fresh
        } catch (e: Exception) {
            // Database briefly unreachable: keep the last good list for up to [staleFor] (finding S-041), then refuse.
            if (cur != null && cur.second.plus(staleFor).isAfter(now)) cur.first else throw e
        }
        return lists.any { it.allows(address) }
    }
}

/**
 * A reseller's markup for one customer (migration 0121): what the customer pays is its reseller's price plus this.
 * [own]: the line is for this customer alone, which beats a line for all customers whatever its network.
 */
data class ResellerMarkup(val reseller: String, val pct: java.math.BigDecimal, val ucr: Long, val own: Boolean = false)

/**
 * Prices in force, in the same levels as messaging.price_at: the business's own price, then its reseller's price plus
 * the reseller's markup (0121, at most three levels deep), then its plan's, then the cost-plus price of its route (its
 * own route before the platform's), then the platform's list price; within each, exact network before '*', then exact
 * class before '*'. Kept apart from the database loading so the order can be tested on its own.
 */
class PriceTable(
    /** Rate card lines keyed by owner: a business (tenant), a shared plan (plan) or the platform (both null). */
    private val prices: Map<Key, Long>,
    /** Which plan each business is on. */
    private val plans: Map<String, String>,
    /** Cost-plus lines keyed by route owner; a null value is a route with no cost-plus price (finding S-131). */
    private val markup: Map<Key, Long?> = emptyMap(),
    /** Reseller markups keyed by (customer, country, network or '*'), the customer's own line already chosen. */
    private val resellers: Map<Triple<String, String, String>, ResellerMarkup> = emptyMap(),
) {
    /** A price line's owner and what it covers. */
    data class Key(val tenant: String?, val plan: String?, val country: String, val network: String, val cls: String)

    /** The price per part in µcr, or null when nothing prices it (the message is refused). */
    fun price(tenantId: String, country: String, network: String, cls: String, depth: Int = 0): Long? {
        val keys = { t: String?, pl: String? -> sequence { for (nn in listOf(network, "*")) for (cc in listOf(cls, "*")) yield(Key(t, pl, country, nn, cc)) } }
        keys(tenantId, null).firstNotNullOfOrNull { prices[it] }?.let { return it }
        if (depth < 3) {
            // The customer's own line before the line for all customers, then exact network before '*' (price_at's order).
            val m = listOfNotNull(resellers[Triple(tenantId, country, network)], resellers[Triple(tenantId, country, "*")]).sortedBy { !it.own }.firstOrNull()
            if (m != null) {
                price(m.reseller, country, network, cls, depth + 1)?.let { base ->
                    // ceil(base * (1 + pct / 100) + ucr), as messaging.price_at works it out.
                    return java.math.BigDecimal(base).multiply(java.math.BigDecimal.ONE.add(m.pct.divide(java.math.BigDecimal(100))))
                        .add(java.math.BigDecimal(m.ucr)).setScale(0, java.math.RoundingMode.CEILING).longValueExact()
                }
            }
        }
        plans[tenantId]?.let { pl -> keys(null, pl).firstNotNullOfOrNull { prices[it] }?.let { return it } }
        // The first route that matches decides; its cost-plus price may be none (null), which falls to the list price.
        listOf(tenantId, null).asSequence().flatMap { keys(it, null) }.firstOrNull { markup.containsKey(it) }?.let { k -> markup[k]?.let { return it } }
        return keys(null, null).firstNotNullOfOrNull { prices[it] }
    }
}

/**
 * Today's prices from messaging.gw_prices, each business's shared plan from messaging.gw_tenant_plans, cost-plus lines
 * and reseller markups, reloaded every [ttl]. Used for the early "no price" refusal and the expected charge; the
 * database prices each message again when it saves it, so a stale cache never mischarges.
 */
class PgPriceBook(private val db: Db, private val clock: Clock, private val ttl: Duration = Duration.ofSeconds(60)) : PriceBook {
    @Volatile private var loaded: Pair<PriceTable, Instant>? = null

    private fun book(): PriceTable {
        val now = clock.instant()
        val cur = loaded
        cur?.takeIf { it.second.plus(ttl).isAfter(now) }?.let { return it.first }
        return try {
            val fresh = db.use { c ->
                val prices = c.prepareStatement("select tenant_id::text, plan_id::text, country, network, class, price_ucr from messaging.gw_prices()").use { ps ->
                    ps.executeQuery().use { rs -> buildMap { while (rs.next()) put(PriceTable.Key(rs.getString(1), rs.getString(2), rs.getString(3), rs.getString(4), rs.getString(5)), rs.getLong(6)) } } }
                val plans = c.prepareStatement("select tenant_id::text, plan_id::text from messaging.gw_tenant_plans()").use { ps ->
                    ps.executeQuery().use { rs -> buildMap { while (rs.next()) put(rs.getString(1), rs.getString(2)) } } }
                val markup = c.prepareStatement("select tenant_id::text, country, network, class, price_ucr from messaging.gw_markup_prices()").use { ps ->
                    ps.executeQuery().use { rs -> buildMap<PriceTable.Key, Long?> { while (rs.next()) put(PriceTable.Key(rs.getString(1), null, rs.getString(2), rs.getString(3), rs.getString(4)), rs.getLong(5).takeUnless { rs.wasNull() }) } } }
                val resellers = c.prepareStatement("select tenant_id::text, reseller_id::text, country, network, markup_pct, markup_ucr, own from messaging.gw_reseller_prices()").use { ps ->
                    ps.executeQuery().use { rs -> buildMap { while (rs.next()) put(Triple(rs.getString(1), rs.getString(3), rs.getString(4)), ResellerMarkup(rs.getString(2), rs.getBigDecimal(5), rs.getLong(6), rs.getBoolean(7))) } } }
                PriceTable(prices, plans, markup, resellers)
            }
            loaded = fresh to now
            fresh
        } catch (e: Exception) {
            // Keep the last good prices for a while (finding S-041); the database prices every message again on saving.
            if (cur != null && cur.second.plus(Duration.ofMinutes(10)).isAfter(now)) cur.first else throw e
        }
    }

    override fun pricePerPart(tenantId: String, countryIso: String, network: Network?, messageClass: MessageClass, currency: String): Long? =
        book().price(tenantId, countryIso, networkKey(network), classKey(messageClass))
}

/**
 * Saves and charges through messaging.gw_accept, encrypting the text with the business's own key first. One call per
 * message for now; batching several submits into one call is the next speed-up (sms/design/queuing.md, Durability).
 *
 * A save whose answer is lost (the connection drops after the database committed) is retried once with the same ref
 * and the same encrypted text. The database refuses the ref as a duplicate, and gw_accepted returns the first result,
 * so the customer gets their message id and is charged once (finding S-031). If even that fails, the client gets a
 * temporary error; a message that was in fact saved is picked up by the gateway's sweep and still sent.
 */
class PgMessageStore(private val db: Db, private val crypto: TenantCrypto) : MessageStore {
    override fun save(account: SmppAccount, draft: Draft): SaveResult {
        val item = jsonObject(linkedMapOf(
            "ref" to draft.ref, "msisdn" to draft.destination.toString(), "country" to draft.countryIso, "network" to networkKey(draft.network),
            "class" to classKey(draft.messageClass), "sender" to draft.source, "parts" to draft.message.parts,
            "encoding" to if (draft.message.alphabet == SmsAlphabet.UCS2) "ucs2" else "gsm7",
            "release_at" to draft.releaseAt.toString(), "expires_at" to draft.expiresAt.toString(),
            "held" to draft.held, "spam" to draft.stopped, "receipt" to draft.wantsReceipt, "customer_ref" to draft.customerRef, "report_url" to draft.reportUrl,
            "text_enc" to crypto.encrypt(account.tenantId, draft.ref, draft.message.text),
        ))
        // The door decides which credential the database checks: an SMPP login, an API key or a web campaign. Anything
        // else is refused here rather than mapped to SMPP, so a new door can never be checked against the wrong table.
        val door = when (account.door) { "http", "web", "smpp" -> account.door; else -> error("unknown door") }
        val first = try { call("select messaging.gw_accept('$door', ?::uuid, ?::jsonb)", account.id, "[$item]") } catch (e: SQLException) {
            // The same item again: either it was never saved (saved now) or it was (duplicate, answered below).
            call("select messaging.gw_accept('$door', ?::uuid, ?::jsonb)", account.id, "[$item]")
        }
        val r = if (first.code == "duplicate") call("select messaging.gw_accepted('$door', ?::uuid, ?)", account.id, draft.ref) else first
        if (r.ok && r.test) return SaveResult.Saved(null, Money(r.price ?: draft.expectedCharge.amountMinor, UCR), test = true, skipped = r.skipped)
        return if (r.ok) SaveResult.Saved(r.id!!, Money(r.price!!, UCR), skipped = r.skipped) else refusal(r.code)
    }

    /** [skipped]: "unreachable" or "blocked" when the database skipped the number (migration 0094), else null. */
    private data class Answer(val ok: Boolean, val code: String?, val id: Long?, val price: Long?, val test: Boolean = false, val skipped: String? = null)

    private fun call(sql: String, cred: String, arg: String): Answer = db.use { c ->
        c.prepareStatement("select r->>'ok', r->>'code', r->'ids'->>0, r->'prices'->>0, r->>'test', r->'skipped'->>0 from ($sql) as x(r)").use { ps ->
            ps.setString(1, cred)
            ps.setString(2, arg)
            ps.executeQuery().use { rs ->
                rs.next()
                Answer(rs.getString(1) == "true", rs.getString(2), rs.getString(3)?.toLong(), rs.getString(4)?.toLong(), rs.getString(5) == "true",
                    // Any word here keeps the message out of the queue; null means it goes out as usual.
                    rs.getString(6))
            }
        }
    }

    companion object {
        /** Fixed refusal texts the HTTP API turns into its codes (HttpApi.codeOf); change both together. */
        const val REASON_SENDER_NOT_TRANSACTIONAL = "sender ID not approved for transactional messages to this country"
        const val REASON_SENDER_NOT_ON_ROUTE = "sender ID not allowed for this destination"
    }

    /** The database's refusal as the SMPP status the client gets (the table in sms/gateway/README.md). */
    private fun refusal(code: String?): SaveResult.Refused = when (code) {
        "no_credit" -> SaveResult.Refused(SmppStatus.VENDOR_NO_CREDIT, "not enough credit")
        "bad_sender" -> SaveResult.Refused(SmppStatus.ESME_RINVSRCADR, "sender ID not approved")
        // Owner, 13 Dec 2026: transactional only from a sender approved for it with documents; a route may carry only
        // the sender names on its list.
        "business_not_transactional" -> SaveResult.Refused(SmppStatus.ESME_RINVSERTYP, "transactional messages not turned on for this account")
        "sender_not_transactional" -> SaveResult.Refused(SmppStatus.ESME_RINVSRCADR, "sender ID not approved for transactional messages")
        "sender_not_on_route" -> SaveResult.Refused(SmppStatus.ESME_RINVSRCADR, "sender ID not allowed for this destination")
        "no_price" -> SaveResult.Refused(SmppStatus.ESME_RINVDSTADR, "no price for this destination")
        // Migration 0114: a country the super admin hasn't opened for this business (SMS pumping guard). The HTTP API
        // reads "country" in the reason as country_not_allowed.
        "country_closed" -> SaveResult.Refused(SmppStatus.ESME_RINVDSTADR, "we don't send to this country for your account yet")
        "not_allowed" -> SaveResult.Refused(SmppStatus.ESME_RINVSERTYP, "not allowed")
        "no_login" -> SaveResult.Refused(SmppStatus.ESME_RBINDFAIL, "login no longer active")
        // Migration 0106: every sign-in belongs to a person, whose allowance and owner's rules apply to each batch.
        "allowance_used" -> SaveResult.Refused(SmppStatus.VENDOR_ALLOWANCE_USED, "your SMS allowance doesn't cover this")
        "not_allowed_by_owner" -> SaveResult.Refused(SmppStatus.VENDOR_NOT_ALLOWED_BY_OWNER, "your owner's rules don't allow this send")
        // The id was already used by another message (a 1 in 2^64 collision, or a campaign number's id that
        // belongs elsewhere): refused for this message only, never retried forever (finding S-073).
        "not_found" -> SaveResult.Refused(SmppStatus.ESME_RSUBMITFAIL, "message id already used")
        else -> SaveResult.Refused(SmppStatus.ESME_RSYSERR, "could not save (${code ?: "unknown"})")
    }
}
