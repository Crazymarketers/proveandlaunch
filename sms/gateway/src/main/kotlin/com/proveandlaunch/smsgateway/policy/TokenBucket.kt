// The per-login speed limit. Shared by all of a login's connections, so opening more binds doesn't raise it.
package com.proveandlaunch.smsgateway.policy

import java.time.Clock

/**
 * A token bucket: [burst] messages at once, refilled at [ratePerSecond]. A refused message gets ESME_RTHROTTLED,
 * which every SMPP client understands as "slow down and retry", so nothing is lost.
 */
class TokenBucket(private val ratePerSecond: Double, private val burst: Int, private val clock: Clock) {
    private var tokens = burst.toDouble()
    private var last = clock.millis()

    /** Takes [n] at once or none (the HTTP API takes one per number in a request). */
    @Synchronized
    fun tryTake(n: Int): Boolean {
        val now = clock.millis()
        tokens = minOf(burst.toDouble(), tokens + (now - last) * ratePerSecond / 1000.0)
        last = now
        if (tokens < n) return false
        tokens -= n
        return true
    }

    @Synchronized
    fun tryTake(): Boolean {
        val now = clock.millis()
        tokens = minOf(burst.toDouble(), tokens + (now - last) * ratePerSecond / 1000.0)
        last = now
        if (tokens < 1.0) return false
        tokens -= 1.0
        return true
    }
}
