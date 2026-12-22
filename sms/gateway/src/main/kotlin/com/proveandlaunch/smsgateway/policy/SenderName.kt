package com.proveandlaunch.smsgateway.policy

/**
 * Whether a sender name is well formed. Since 22 Dec 2026 a business may send under any name, with no request or
 * approval (owner; migration 0124), so the gateway no longer compares the name with a list of approved names. It only
 * refuses what no network can carry: up to 11 letters, digits, spaces, '.', '&' or '-' with at least one letter, or a
 * number of 3 to 15 digits. The same rule as messaging.sender_ok, which also refuses generic, authority and other
 * businesses' protected names (and look-alikes) when each message is saved.
 */
object SenderName {
    private val ALPHA = Regex("^[A-Za-z0-9 .&-]{1,11}$")
    private val LETTER = Regex("[A-Za-z]")
    private val NUMBER = Regex("^[0-9]{3,15}$")

    /** True when [name] (as the client sent it) is a name or number a network can carry. */
    fun valid(name: String): Boolean = (ALPHA.matches(name) && LETTER.containsMatchIn(name)) || NUMBER.matches(name)
}
