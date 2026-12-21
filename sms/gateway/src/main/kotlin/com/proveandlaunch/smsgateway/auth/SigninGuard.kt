package com.proveandlaunch.smsgateway.auth

import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.util.ArrayDeque
import java.util.concurrent.ConcurrentHashMap

/**
 * Failed-sign-in limits for the HTTP API's username + password (migration 0106), written so that nobody can lock a
 * real person out and a lockout says nothing about whether a username exists (finding S-339). SMPP keeps [BindGuard],
 * whose binds come only from listed addresses.
 *
 *  * Per address: too many failures from one address (any usernames) lock that address.
 *  * Per address and username: too many failures for one username from one address lock that pair.
 *  * Per username, from addresses it hasn't signed in from lately: a wide guess spread over many addresses still
 *    stops (so an 8-character password can't be brute-forced from a botnet, S-340), while an address that signed in
 *    with the right password in the last [trustFor] keeps working through it.
 *
 * Every well-formed username is counted the same way whether or not it exists, so a 429 never confirms a name. A
 * success clears only that address's count for that username: one valid sign-in can't wash an address's failures
 * for other usernames away. Memory is bounded: the maps are pruned when they grow large.
 */
class SigninGuard(
    private val maxFailures: Int,
    private val window: Duration,
    private val clock: Clock,
    private val trustFor: Duration = Duration.ofDays(30),
) {
    private val byIp = ConcurrentHashMap<String, ArrayDeque<Instant>>()
    private val byPair = ConcurrentHashMap<String, ArrayDeque<Instant>>()
    private val byName = ConcurrentHashMap<String, ArrayDeque<Instant>>()
    // "username|address" -> when that address last signed in with the right password.
    private val trusted = ConcurrentHashMap<String, Instant>()

    /** Whether a sign-in for [username] from [ip] is refused right now (before the password is even checked). */
    fun isLocked(ip: String, username: String): Boolean {
        if (count(byIp, ip) >= maxFailures) return true
        if (count(byPair, pair(ip, username)) >= maxFailures) return true
        return !isTrusted(ip, username) && count(byName, username) >= maxFailures * 2
    }

    /** Records a failed sign-in for a well-formed [username] (whether it exists or not) from [ip]. */
    fun recordFailure(ip: String, username: String?) {
        add(byIp, ip)
        if (username != null) {
            add(byPair, pair(ip, username))
            // Failures from an address the username trusts don't count towards locking out everyone else.
            if (!isTrusted(ip, username)) add(byName, username)
        }
        if (byIp.size > 50_000) prune(byIp)
        if (byPair.size > 50_000) prune(byPair)
        if (byName.size > 50_000) prune(byName)
    }

    /** A right password: forgives this address's typos for this username only, and trusts the address for a while. */
    fun recordSuccess(ip: String, username: String) {
        byPair.remove(pair(ip, username))
        if (trusted.size > 100_000) {
            val cutoff = clock.instant().minus(trustFor)
            trusted.entries.removeIf { it.value.isBefore(cutoff) }
            if (trusted.size > 100_000) trusted.clear()
        }
        trusted[pair(ip, username)] = clock.instant()
    }

    private fun isTrusted(ip: String, username: String): Boolean =
        trusted[pair(ip, username)]?.plus(trustFor)?.isAfter(clock.instant()) == true

    private fun pair(ip: String, username: String) = "$username|$ip"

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
