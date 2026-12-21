package com.proveandlaunch.smsgateway.policy

import java.time.Instant
import java.time.LocalTime
import java.time.ZoneId
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * Promotion hours per country and weekday, and blocked countries (migration 0108, IND-019 and IND-021): Nigeria as
 * before, South Africa's short Saturday and closed Sunday, countries without hours at once.
 */
class CountryRulesTest {
    private val za = ZoneId.of("Africa/Johannesburg")
    private val hours = PromoHours(PromoHours.NIGERIA + (1..5).map { PromoHours.Window("ZA", za, it, LocalTime.of(8, 0), LocalTime.of(20, 0)) } +
        PromoHours.Window("ZA", za, 6, LocalTime.of(9, 0), LocalTime.of(13, 0)))

    @Test fun `Nigeria keeps 08 to 20 Lagos time`() {
        assertEquals(Instant.parse("2026-12-21T07:00:00Z"), hours.releaseAt(Instant.parse("2026-12-21T05:00:00Z"), "NG"))
        assertEquals(Instant.parse("2026-12-21T12:00:00Z"), hours.releaseAt(Instant.parse("2026-12-21T12:00:00Z"), "NG"))
        assertEquals(Instant.parse("2026-12-22T07:00:00Z"), hours.releaseAt(Instant.parse("2026-12-21T19:30:00Z"), "NG"))
    }

    @Test fun `the closing minute itself is closed, and New York hours follow daylight saving`() {
        // 20:00 Lagos exactly (19:00 UTC) waits for tomorrow 08:00.
        assertEquals(Instant.parse("2026-12-22T07:00:00Z"), hours.releaseAt(Instant.parse("2026-12-21T19:00:00Z"), "NG"))
        val ny = PromoHours((1..7).map { PromoHours.Window("US", ZoneId.of("America/New_York"), it, LocalTime.of(11, 0), LocalTime.of(20, 0)) })
        // Winter: 11:00 New York is 16:00 UTC; summer: 15:00 UTC.
        assertEquals(Instant.parse("2026-01-15T16:00:00Z"), ny.releaseAt(Instant.parse("2026-01-15T06:00:00Z"), "US"))
        assertEquals(Instant.parse("2026-07-15T15:00:00Z"), ny.releaseAt(Instant.parse("2026-07-15T06:00:00Z"), "US"))
    }

    @Test fun `South Africa closes Saturday at 13 and opens again on Monday`() {
        // Saturday 26 Dec 2026, 14:00 Johannesburg (12:00 UTC): next is Monday 28 Dec 08:00 (06:00 UTC).
        assertEquals(Instant.parse("2026-12-28T06:00:00Z"), hours.releaseAt(Instant.parse("2026-12-26T12:00:00Z"), "ZA"))
        // Sunday morning waits for Monday too.
        assertEquals(Instant.parse("2026-12-28T06:00:00Z"), hours.releaseAt(Instant.parse("2026-12-27T08:00:00Z"), "ZA"))
        // Saturday 10:00 is open.
        assertEquals(Instant.parse("2026-12-26T08:00:00Z"), hours.releaseAt(Instant.parse("2026-12-26T08:00:00Z"), "ZA"))
    }

    @Test fun `a country without hours sends at once, and new hours replace old ones whole`() {
        val now = Instant.parse("2026-12-21T02:00:00Z")
        assertEquals(now, hours.releaseAt(now, "GH"))
        hours.replace(emptyList())
        assertEquals(now, hours.releaseAt(now, "NG"))
    }

    @Test fun `the US and Canada are blocked until the super admin opens them`() {
        val b = BlockedCountries()
        assertTrue(b.isBlocked("US") && b.isBlocked("CA"))
        assertFalse(b.isBlocked("NG"))
        b.replace(setOf("CA"))
        assertFalse(b.isBlocked("US"))
    }
}
