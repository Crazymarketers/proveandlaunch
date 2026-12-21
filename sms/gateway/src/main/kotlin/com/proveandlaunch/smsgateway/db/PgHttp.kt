// The HTTP API's database side, through the gw_* functions only (migration 0085): API keys by prefix, saved answers
// for Idempotency-Key, and a business's own messages and balance, each scoped by the key that asks.
package com.proveandlaunch.smsgateway.db

import com.proveandlaunch.smsgateway.MessageClass
import com.proveandlaunch.smsgateway.SmppAccount
import com.proveandlaunch.smsgateway.auth.IpAllowList
import com.proveandlaunch.smsgateway.http.ApiKey
import com.proveandlaunch.smsgateway.http.ApiKeyStore
import com.proveandlaunch.smsgateway.http.ApiMessage
import com.proveandlaunch.smsgateway.http.ApiReads
import com.proveandlaunch.smsgateway.http.IdemStart
import com.proveandlaunch.smsgateway.http.IdempotencyStore
import com.proveandlaunch.smsgateway.http.WebhookJob
import com.proveandlaunch.smsgateway.http.WebhookStore
import java.sql.ResultSet
import java.sql.Timestamp
import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap

/**
 * Keys from messaging.gw_api_key, cached for [ttl] (a revoked key or a business with SMS turned off stops within
 * that time), at most [maxCached] at once. Unknown prefixes are remembered for [unknownTtl] (finding S-056), so a
 * stranger guessing prefixes from many addresses costs one database call per prefix per 10 seconds, not one per
 * request on the pool that sending also uses. A brand-new key can therefore take up to that long to start working.
 */
class PgApiKeyStore(private val db: Db, private val clock: Clock, private val ttl: Duration = Duration.ofSeconds(30),
                    private val maxQueued: Int = 10_000, private val maxCached: Int = 50_000,
                    private val unknownTtl: Duration = Duration.ofSeconds(10)) : ApiKeyStore {
    private data class Cached(val key: ApiKey?, val at: Instant)
    private val cache = ConcurrentHashMap<String, Cached>()

    override fun findByPrefix(prefix: String): ApiKey? {
        if (!prefix.matches(Regex("^[a-z0-9]{10}$"))) return null
        val now = clock.instant()
        cache[prefix]?.takeIf { it.at.plus(if (it.key == null) unknownTtl else ttl).isAfter(now) }?.let { return it.key }
        val key = db.use { c ->
            c.prepareStatement("select key_id::text, tenant_id::text, secret_hash, mode, allowed_cidrs, tps, status, can_text, senders, classes from messaging.gw_api_key(?)").use { ps ->
                ps.setString(1, prefix)
                ps.executeQuery().use { rs -> if (!rs.next()) null else toKey(prefix, rs) }
            }
        }
        if (cache.size >= maxCached) cache.clear() // a crude cap; keys are re-read on the next request
        cache[prefix] = Cached(key, now)
        return key
    }

    private fun toKey(prefix: String, rs: ResultSet): ApiKey {
        @Suppress("UNCHECKED_CAST")
        val cidrs = (rs.getArray("allowed_cidrs").array as Array<String>).toList()
        @Suppress("UNCHECKED_CAST")
        val senders = (rs.getArray("senders").array as Array<String>).toSet()
        // Only the kinds of message the platform allowed this key (finding S-052); the database checks again on save.
        @Suppress("UNCHECKED_CAST")
        val classes = (rs.getArray("classes").array as Array<String>).mapNotNull { k -> MessageClass.entries.firstOrNull { classKey(it) == k } }.toSet()
        val tps = rs.getInt("tps")
        val account = SmppAccount(
            id = rs.getString("key_id"), tenantId = rs.getString("tenant_id"), systemId = "api:$prefix", passwordHash = "",
            // Not used for HTTP (the key has its own list below); "nobody" so it can never let a bind through.
            allowedIps = IpAllowList.parse(emptyList()), maxBinds = 0, tps = tps.toDouble(), burst = tps.coerceAtLeast(1),
            senders = senders, countries = null, classes = classes,
            defaultClass = if (MessageClass.TRANSACTIONAL in classes) MessageClass.TRANSACTIONAL else classes.firstOrNull() ?: MessageClass.TRANSACTIONAL,
            currency = UCR, maxQueued = maxQueued,
            active = rs.getString("status") == "active" && rs.getBoolean("can_text"),
            door = "http", test = rs.getString("mode") == "test",
        )
        return ApiKey(account, prefix, rs.getString("secret_hash"), if (cidrs.isEmpty()) null else IpAllowList.parse(cidrs))
    }
}

/** Saved answers for Idempotency-Key (messaging.http_idempotency, 24 hours). */
class PgIdempotency(private val db: Db) : IdempotencyStore {
    override fun begin(keyId: String, idemKey: String, requestHash: String): IdemStart = db.use { c ->
        c.prepareStatement("select state, status_code, response from messaging.gw_idem_begin(?::uuid, ?, ?)").use { ps ->
            ps.setString(1, keyId); ps.setString(2, idemKey); ps.setString(3, requestHash)
            ps.executeQuery().use { rs ->
                rs.next()
                when (rs.getString(1)) {
                    "new" -> IdemStart.New
                    "done" -> IdemStart.Done(rs.getInt(2), rs.getString(3))
                    "clash" -> IdemStart.Clash
                    else -> IdemStart.Pending
                }
            }
        }
    }

    override fun finish(keyId: String, idemKey: String, status: Int?, body: String?) = db.use { c ->
        c.prepareStatement("select messaging.gw_idem_finish(?::uuid, ?, ?, ?)").use { ps ->
            ps.setString(1, keyId); ps.setString(2, idemKey)
            if (status == null) ps.setNull(3, java.sql.Types.INTEGER) else ps.setInt(3, status)
            ps.setString(4, body)
            ps.execute()
        }
        Unit
    }
}

/** A business's own messages and balance, by the key that asks. */
class PgApiReads(private val db: Db, private val clock: Clock = Clock.systemUTC()) : ApiReads {
    /** When each key was last marked used here, so a busy key costs one database write a minute, not one a request (S-057). */
    private val lastMarked = ConcurrentHashMap<String, Instant>()
    private val cols = "ref, status, class, sender, msisdn, parts, price_ucr, error_code, customer_ref, accepted_at, release_at, submitted_at, done_at, messaging.gw_error_meaning(error_code, status)"

    override fun message(keyId: String, ref: String): ApiMessage? = db.use { c ->
        c.prepareStatement("select $cols from messaging.gw_message(?::uuid, ?)").use { ps ->
            ps.setString(1, keyId); ps.setString(2, ref)
            ps.executeQuery().use { rs -> if (rs.next()) row(rs) else null }
        }
    }

    override fun messages(keyId: String, since: Instant?, status: String?, after: String?, limit: Int): List<ApiMessage> = db.use { c ->
        c.prepareStatement("select $cols from messaging.gw_messages(?::uuid, ?, ?, ?, ?)").use { ps ->
            ps.setString(1, keyId)
            ps.setTimestamp(2, since?.let(Timestamp::from))
            ps.setString(3, status); ps.setString(4, after); ps.setInt(5, limit)
            ps.executeQuery().use { rs -> buildList { while (rs.next()) add(row(rs)) } }
        }
    }

    override fun balanceUcr(keyId: String): Long? = db.use { c ->
        c.prepareStatement("select messaging.gw_balance(?::uuid)").use { ps ->
            ps.setString(1, keyId)
            ps.executeQuery().use { rs -> if (rs.next()) rs.getLong(1).takeIf { !rs.wasNull() } else null }
        }
    }

    override fun maySpend(keyId: String, costUcr: Long): String? = db.use { c ->
        c.prepareStatement("select messaging.gw_may_spend(?::uuid, ?)").use { ps ->
            ps.setString(1, keyId); ps.setLong(2, costUcr)
            ps.executeQuery().use { rs -> if (rs.next()) rs.getString(1) else null }
        }
    }

    override fun keyUsed(keyId: String) {
        val now = clock.instant()
        val prev = lastMarked[keyId]
        if (prev != null && prev.plusSeconds(60).isAfter(now)) return
        if (lastMarked.size > 50_000) lastMarked.clear()
        lastMarked[keyId] = now
        db.use { c -> c.prepareStatement("select messaging.gw_key_used(?::uuid)").use { ps -> ps.setString(1, keyId); ps.execute() } }
    }

    private fun row(rs: ResultSet) = ApiMessage(
        rs.getString(1), rs.getString(2), rs.getString(3), rs.getString(4), rs.getLong(5), rs.getInt(6), rs.getLong(7), rs.getString(8),
        rs.getString(9), rs.getTimestamp(10).toInstant(), rs.getTimestamp(11).toInstant(), rs.getTimestamp(12)?.toInstant(), rs.getTimestamp(13)?.toInstant(),
        rs.getString(14),
    )
}

/** The webhook queue: messaging.gw_webhooks_due hands out leased reports, gw_webhook_done records each post. */
class PgWebhookStore(private val db: Db) : WebhookStore {
    override fun due(limit: Int, skip: Set<String>): List<WebhookJob> = db.use { c ->
        c.prepareStatement("select id, tenant_id::text, url, body, attempts, secret_version from messaging.gw_webhooks_due(?, ?::uuid[])").use { ps ->
            ps.setInt(1, limit)
            ps.setArray(2, c.createArrayOf("text", skip.toTypedArray()))
            ps.executeQuery().use { rs -> buildList { while (rs.next()) add(WebhookJob(rs.getLong(1), rs.getString(2), rs.getString(3), rs.getString(4), rs.getInt(5), rs.getInt(6))) } }
        }
    }

    override fun done(id: Long, ok: Boolean, error: String?) = db.use { c ->
        c.prepareStatement("select messaging.gw_webhook_done(?, ?, ?)").use { ps ->
            ps.setLong(1, id); ps.setBoolean(2, ok); ps.setString(3, error); ps.execute()
        }
        Unit
    }
}
