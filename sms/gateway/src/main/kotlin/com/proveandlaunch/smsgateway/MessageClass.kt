// The three kinds of message the gateway carries. The kind decides the queue lane, the price list, the DND rule
// and the promo-hours rule, so it is fixed at acceptance and never changes afterwards.
package com.proveandlaunch.smsgateway

/**
 * What a message is for. Lanes are released in this order, so a one-time code is never stuck behind a marketing
 * blast (design decision 2026-12-11: priority lanes OTP > transactional > marketing).
 */
enum class MessageClass {
    /** One-time codes sent by a business's own systems. We do not sell an OTP product; this is only a lane. */
    OTP,

    /** Alerts the person expects (bank alerts, receipts). Reaches DND numbers, as Nigerian rules allow. */
    TRANSACTIONAL,

    /** Promotions. Never sent to DND numbers and only released between 08:00 and 20:00 local time. */
    MARKETING;

    companion object {
        /**
         * Reads the SMPP service_type a client chose. Blank means the login's default. Unknown words return null
         * (and the message is refused) rather than silently falling back, so a typo never sends promotions down the
         * transactional route.
         */
        fun fromServiceType(serviceType: String?, default: MessageClass): MessageClass? =
            when (serviceType?.trim()?.uppercase().orEmpty()) {
                "" -> default
                "OTP" -> OTP
                "TXN", "TRANS", "TRANSACTIONAL" -> TRANSACTIONAL
                "MKT", "PROMO", "MARKETING" -> MARKETING
                else -> null
            }
    }
}
