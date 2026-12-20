// Prices and the credit balance. The platform has one ledger (modules/billing/ledger.ts in the app); these
// interfaces are how the gateway reaches it, so the gateway never keeps a balance of its own in production.
package com.proveandlaunch.smsgateway.billing

import com.proveandlaunch.smsgateway.MessageClass
import com.proveandlaunch.smsgateway.text.Network
import java.util.concurrent.ConcurrentHashMap

/** An amount in minor units (kobo, cents) of [currency], so money is never a floating-point number. */
data class Money(val amountMinor: Long, val currency: String)

/**
 * Sell prices per SMS part. Prices come from the super admin's price book, never from code (shared rules, Billing).
 * One list per currency, because a business is billed in its own currency (the gateway is multi-currency).
 */
fun interface PriceBook {
    /**
     * Price per part in minor units (micro-credits in production), or null when we have no price (and so no route): the
     * message is refused. [tenantId] lets a business have its own price before the platform's.
     */
    fun pricePerPart(tenantId: String, countryIso: String, network: Network?, messageClass: MessageClass, currency: String): Long?
}

/** Tests and development. A null network is the country's default price, used when the network has none. */
class InMemoryPriceBook : PriceBook {
    private val prices = ConcurrentHashMap<String, Long>()
    private fun key(c: String, n: Network?, m: MessageClass, cur: String) = "$c|${n ?: "*"}|$m|$cur"

    fun set(countryIso: String, network: Network?, messageClass: MessageClass, currency: String, minor: Long) {
        prices[key(countryIso, network, messageClass, currency)] = minor
    }

    override fun pricePerPart(tenantId: String, countryIso: String, network: Network?, messageClass: MessageClass, currency: String) =
        prices[key(countryIso, network, messageClass, currency)] ?: prices[key(countryIso, null, messageClass, currency)]
}

/**
 * Takes payment when a message is accepted. Decided 2026-12-11: we charge at acceptance and do not refund
 * automatically (failed and expired messages included); a super admin may refund by hand, with an audit entry.
 */
interface Ledger {
    /** Debits [amount] from the business if the balance covers it. All or nothing; [reference] is the message id. */
    fun tryCharge(tenantId: String, amount: Money, reference: String): Boolean
}

/** A ledger in memory, for tests and development only. */
class InMemoryLedger : Ledger {
    private val balances = HashMap<String, Long>()

    @Synchronized fun credit(tenantId: String, currency: String, minor: Long) {
        balances.merge("$tenantId|$currency", minor, Long::plus)
    }

    @Synchronized fun balance(tenantId: String, currency: String): Long = balances["$tenantId|$currency"] ?: 0

    @Synchronized override fun tryCharge(tenantId: String, amount: Money, reference: String): Boolean {
        val key = "$tenantId|${amount.currency}"
        val have = balances[key] ?: 0
        if (amount.amountMinor < 0 || have < amount.amountMinor) return false
        balances[key] = have - amount.amountMinor
        return true
    }
}
