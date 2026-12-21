// Numbers that moved network (mobile number portability), from number lookups (migration 0120, IND-024 G10). The app
// looks numbers up and keeps the answers for 30 days; the gateway reloads the moved ones every 15 minutes.
package com.proveandlaunch.smsgateway.policy

/**
 * Where a ported number really is, so the route for its real network carries it. Only routing and our own cost use
 * this: the business's price stays the one for the number's prefix, which is what it was shown before sending and what
 * the daily money check recomputes. A number not in the list routes by its prefix, as before.
 */
class PortedNumbers {
    @Volatile private var moved: Map<Long, String> = emptyMap()

    /** Swaps in the whole list (msisdn to our network key). The caller hands over a new map and never changes it after. */
    fun replace(numbers: Map<Long, String>) { moved = numbers }

    /** The real network key for [msisdn] when it moved, else null. */
    fun networkOf(msisdn: Long): String? = moved[msisdn]

    /** How many moved numbers are loaded, for the start-up log. */
    fun size(): Int = moved.size
}
