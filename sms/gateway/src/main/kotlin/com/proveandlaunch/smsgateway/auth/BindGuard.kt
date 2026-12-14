// Slows down password guessing (lockout) and caps how many connections one login can hold open.
package com.proveandlaunch.smsgateway.auth

import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.util.ArrayDeque
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

/**
 * Counts failed binds in a sliding window, by address and by login. An address with [maxFailures] failures is locked
 * for every login; a login with twice that many failures (from any addresses) is locked for every address, which
 * stops a spread-out guess at one login. While locked, even the right password is refused.
 */
class BindGuard(private val maxFailures: Int, private val window: Duration, private val clock: Clock) {
    private val byIp = ConcurrentHashMap<String, ArrayDeque<Instant>>()
    private val byLogin = ConcurrentHashMap<String, ArrayDeque<Instant>>()

    /** Whether binds from this address or to this login are refused right now. */
    fun isLocked(ip: String, systemId: String): Boolean =
        count(byIp, ip) >= maxFailures || count(byLogin, systemId) >= maxFailures * 2

    /**
     * Records a failed bind. [countForLogin] is false when the attempt came from an address the login doesn't allow:
     * otherwise anyone who knows a system_id could keep that business locked out (finding S-017).
     */
    fun recordFailure(ip: String, systemId: String, countForLogin: Boolean = true) {
        add(byIp, ip)
        if (countForLogin) add(byLogin, systemId)
        // Keep memory bounded when many addresses try once each.
        if (byIp.size > 50_000) prune(byIp)
        if (byLogin.size > 50_000) prune(byLogin)
    }

    /** A good bind forgives the address's earlier typos, not the login's: guesses from elsewhere still count. */
    fun recordSuccess(ip: String, @Suppress("UNUSED_PARAMETER") systemId: String) {
        byIp.remove(ip)
    }

    private fun add(map: ConcurrentHashMap<String, ArrayDeque<Instant>>, key: String) {
        val q = map.computeIfAbsent(key) { ArrayDeque() }
        synchronized(q) { q.addLast(clock.instant()); trim(q); while (q.size > maxFailures * 4) q.removeFirst() }
    }

    private fun count(map: ConcurrentHashMap<String, ArrayDeque<Instant>>, key: String): Int {
        val q = map[key] ?: return 0
        return synchronized(q) { trim(q); q.size }
    }

    private fun trim(q: ArrayDeque<Instant>) {
        val cutoff = clock.instant().minus(window)
        while (q.isNotEmpty() && !q.peekFirst().isAfter(cutoff)) q.removeFirst()
    }

    private fun prune(map: ConcurrentHashMap<String, ArrayDeque<Instant>>) {
        map.entries.removeIf { (_, q) -> synchronized(q) { trim(q); q.isEmpty() } }
    }
}

/** Open connections per login, so a client cannot hold every socket on the server. */
class BindRegistry {
    private val open = ConcurrentHashMap<String, AtomicInteger>()

    /** Takes a slot if fewer than [max] are in use. */
    fun tryOpen(accountId: String, max: Int): Boolean {
        val c = open.computeIfAbsent(accountId) { AtomicInteger() }
        while (true) {
            val n = c.get()
            if (n >= max) return false
            if (c.compareAndSet(n, n + 1)) return true
        }
    }

    /** Frees a slot when a connection closes. */
    fun close(accountId: String) {
        open[accountId]?.updateAndGet { maxOf(0, it - 1) }
    }

    fun open(accountId: String): Int = open[accountId]?.get() ?: 0

    fun total(): Int = open.values.sumOf { it.get() }
}
