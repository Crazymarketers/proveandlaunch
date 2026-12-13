// A clock tests can move forward by hand, so time rules (lockouts, rate limits, promo hours) are tested exactly.
package com.proveandlaunch.smsgateway

import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset

class FakeClock(private var now: Instant = Instant.parse("2026-12-12T10:00:00Z")) : Clock() {
    fun advance(d: Duration) { now = now.plus(d) }
    fun set(i: Instant) { now = i }
    override fun instant(): Instant = now
    override fun getZone(): ZoneId = ZoneOffset.UTC
    override fun withZone(zone: ZoneId?): Clock = this
}
