// When marketing may be released in each country. Nigeria: 08:00-20:00 Lagos time, as Nigerian platforms enforce
// (the rule Nigerian platforms show their customers).
package com.proveandlaunch.smsgateway.policy

import java.time.Instant
import java.time.LocalTime
import java.time.ZoneId

/** Marketing accepted outside the hours is kept and released at the next opening time, not refused. */
class PromoHours(private val windows: Map<String, Window> = mapOf("NG" to Window(ZoneId.of("Africa/Lagos"), LocalTime.of(8, 0), LocalTime.of(20, 0)))) {
    data class Window(val zone: ZoneId, val start: LocalTime, val end: LocalTime)

    /** When a marketing message to [countryIso] accepted at [now] may go. Countries without a window go at once. */
    fun releaseAt(now: Instant, countryIso: String): Instant {
        val w = windows[countryIso] ?: return now
        val local = now.atZone(w.zone)
        val t = local.toLocalTime()
        return when {
            t < w.start -> local.with(w.start).toInstant()
            t >= w.end -> local.plusDays(1).with(w.start).toInstant()
            else -> now
        }
    }
}
