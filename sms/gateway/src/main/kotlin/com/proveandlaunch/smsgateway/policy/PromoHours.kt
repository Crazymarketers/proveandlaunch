// When marketing may be released in each country, in that country's own time (migration 0108, IND-019). The super
// admin sets them per weekday (messaging.promo_hours, read through gw_config every minute); until the first load the
// gateway uses Nigeria's 08:00-20:00 Lagos rule, which Nigerian networks enforce.
package com.proveandlaunch.smsgateway.policy

import java.time.DayOfWeek
import java.time.Instant
import java.time.LocalTime
import java.time.ZoneId

/**
 * Marketing accepted outside the hours is kept and released at the next opening time, not refused. A country with
 * hours sends promotions only inside them; a weekday it has no hours for (South Africa's Sunday) is closed all day.
 * A country with no hours at all sends at once.
 */
class PromoHours(windows: List<Window> = NIGERIA) {
    /** One country's hours on one ISO weekday (1 = Monday). */
    data class Window(val country: String, val zone: ZoneId, val day: Int, val opens: LocalTime, val closes: LocalTime) {
        init { require(day in 1..7 && closes > opens) { "bad promo window" } }
    }

    @Volatile private var byCountry: Map<String, Map<DayOfWeek, Window>> = index(windows)

    /** Swaps in the super admin's hours whole, so a check never sees half a list. */
    fun replace(windows: List<Window>) { byCountry = index(windows) }

    /** When a marketing message to [countryIso] accepted at [now] may go. Countries without hours go at once. */
    fun releaseAt(now: Instant, countryIso: String): Instant {
        val days = byCountry[countryIso] ?: return now
        val zone = days.values.first().zone
        val local = now.atZone(zone)
        // Today and up to a week ahead: the first window that hasn't closed yet.
        for (ahead in 0..7) {
            val date = local.toLocalDate().plusDays(ahead.toLong())
            val w = days[date.dayOfWeek] ?: continue
            val opens = date.atTime(w.opens).atZone(zone)
            val closes = date.atTime(w.closes).atZone(zone)
            if (ahead == 0 && !local.isBefore(closes)) continue
            return if (ahead == 0 && !local.isBefore(opens)) now else opens.toInstant()
        }
        return now
    }

    private fun index(windows: List<Window>) =
        windows.groupBy { it.country }.mapValues { (_, ws) -> ws.associateBy { DayOfWeek.of(it.day) } }

    companion object {
        /** Nigeria's rule (NCC direction): 08:00-20:00 Lagos time, every day. */
        val NIGERIA = (1..7).map { Window("NG", ZoneId.of("Africa/Lagos"), it, LocalTime.of(8, 0), LocalTime.of(20, 0)) }
    }
}
