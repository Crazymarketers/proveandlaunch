// What the HTTP API needs besides the acceptance path: API keys, saved answers for Idempotency-Key, and the
// business's own messages and balance. Interfaces with in-memory versions (development and tests) here; the Postgres
// versions are in db/PgHttp.kt and reach the database only through the gw_* functions.
package com.proveandlaunch.smsgateway.http

import com.proveandlaunch.smsgateway.SmppAccount
import com.proveandlaunch.smsgateway.auth.IpAllowList
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap

/**
 * An API key as the gateway uses it. [account] carries the business, sender names and speed limit through the same
 * acceptance path as an SMPP login (door "http"). [secretHash] is the SHA-256 hex of the secret, as the app stores it
 * (modules/messaging/secrets.ts). [allowed] null means any address (an empty list on the console).
 */
class ApiKey(val account: SmppAccount, val prefix: String, val secretHash: String, val allowed: IpAllowList?) {
    /** Never print the hash. */
    override fun toString() = "ApiKey(prefix=$prefix, tenant=${account.tenantId}, test=${account.test})"
}

/** Keys by their public prefix. Cached by implementations; a revoked key stops within the cache time. */
fun interface ApiKeyStore {
    fun findByPrefix(prefix: String): ApiKey?
}

/** One message as its business sees it through the API: never the text, the partner or our cost. */
data class ApiMessage(
    val ref: String, val status: String, val messageClass: String, val sender: String, val msisdn: Long, val parts: Int,
    val priceUcr: Long, val errorCode: String?, val customerRef: String?, val acceptedAt: Instant, val releaseAt: Instant,
    val submittedAt: Instant?, val doneAt: Instant?,
    /** What [errorCode] means in plain words (messaging.gw_error_meaning), so nobody has to look a code up. */
    val errorMeaning: String? = null,
)

/** The business's own messages and balance, always scoped by the key that asks. */
interface ApiReads {
    fun message(keyId: String, ref: String): ApiMessage?
    fun messages(keyId: String, since: Instant?, status: String?, after: String?, limit: Int): List<ApiMessage>
    /** Micro-credits the business can spend now, or null when the key is no longer active. */
    fun balanceUcr(keyId: String): Long?
    /** Marks the key used (for the console's "last used"); cheap and rate-limited by the implementation. */
    fun keyUsed(keyId: String) {}
    /**
     * Whether a person's sign-in may spend [costUcr] now under their owner's rules (migration 0106): null when it may,
     * else allowance_used or not_allowed_by_owner. Only for the estimate; every send is checked again on save.
     */
    fun maySpend(keyId: String, costUcr: Long): String? = null
}

/** The first answer to a request sent with an Idempotency-Key. */
sealed interface IdemStart {
    /** Nothing seen before: go ahead (the key is now taken). */
    data object New : IdemStart
    /** Answered before: return this again and do nothing. */
    data class Done(val status: Int, val body: String) : IdemStart
    /** The same key with a different request. */
    data object Clash : IdemStart
    /** The first request with this key is still running. */
    data object Pending : IdemStart
}

interface IdempotencyStore {
    fun begin(keyId: String, idemKey: String, requestHash: String): IdemStart
    /** Saves the answer; a null [status] lets the key go so a retry runs again (the request failed on our side). */
    fun finish(keyId: String, idemKey: String, status: Int?, body: String?)
}

/** Development and tests: keys from a list. */
class InMemoryApiKeyStore(keys: List<ApiKey>) : ApiKeyStore {
    private val byPrefix = keys.associateBy { it.prefix }
    override fun findByPrefix(prefix: String): ApiKey? = byPrefix[prefix]
}

/** Development and tests: answers kept in memory for 24 hours, at most [max] at once (the oldest go first). */
class InMemoryIdempotency(private val clock: java.time.Clock, private val max: Int = 10_000) : IdempotencyStore {
    private data class Entry(val hash: String, val at: Instant, val status: Int?, val body: String?)
    private val map = object : LinkedHashMap<String, Entry>() {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Entry>?) = size > max
    }

    @Synchronized override fun begin(keyId: String, idemKey: String, requestHash: String): IdemStart {
        val k = "$keyId|$idemKey"
        val now = clock.instant()
        val e = map[k]?.takeIf { it.at.plusSeconds(86_400).isAfter(now) }
        if (e == null) { map[k] = Entry(requestHash, now, null, null); return IdemStart.New }
        if (e.hash != requestHash) return IdemStart.Clash
        if (e.status != null) return IdemStart.Done(e.status, e.body ?: "")
        return IdemStart.Pending
    }

    @Synchronized override fun finish(keyId: String, idemKey: String, status: Int?, body: String?) {
        val k = "$keyId|$idemKey"
        val e = map[k] ?: return
        if (status == null) map.remove(k) else map[k] = e.copy(status = status, body = body)
    }
}

/** Development: no stored messages; the balance is whatever [balance] says. */
class InMemoryApiReads(private val balance: (tenantId: String) -> Long?) : ApiReads {
    private val tenantOfKey = ConcurrentHashMap<String, String>()
    fun remember(key: ApiKey) { tenantOfKey[key.account.id] = key.account.tenantId }
    override fun message(keyId: String, ref: String): ApiMessage? = null
    override fun messages(keyId: String, since: Instant?, status: String?, after: String?, limit: Int): List<ApiMessage> = emptyList()
    override fun balanceUcr(keyId: String): Long? = tenantOfKey[keyId]?.let(balance)
}
