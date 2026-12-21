// Countries we don't send to at all (migration 0108, IND-021). The super admin keeps the list (messaging.country_blocks,
// read through gw_config every minute). Until the first load, the US and Canada are blocked, as in the database:
// carriers there drop texts from senders without 10DLC, toll-free or short-code registration, which we don't hold.
package com.proveandlaunch.smsgateway.policy

/** A refusal before anything is charged: the message never reaches a partner that would drop it after we paid. */
class BlockedCountries(countries: Set<String> = DEFAULT) {
    @Volatile private var blocked: Set<String> = countries.toSet()

    /** Swaps in the super admin's list whole. */
    fun replace(countries: Set<String>) { blocked = countries.toSet() }

    /** Whether texts to [countryIso] are refused. */
    fun isBlocked(countryIso: String): Boolean = countryIso in blocked

    companion object {
        /** The list in the database at migration 0108, used until the first load. */
        val DEFAULT = setOf("US", "CA")
    }
}
