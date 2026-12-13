// Cleans destination numbers and finds their country and (for Nigeria) their mobile network.
package com.proveandlaunch.smsgateway.text

/**
 * Phone numbers are stored as one Long (E.164 digits without "+"): 8 bytes instead of a 15-character string, which
 * matters at a million numbers per upload (decision 2026-12-11: msisdn as bigint).
 */
object Msisdn {
    private val separators = Regex("""[\s\-.()/]""")

    /**
     * Turns what a client typed into E.164 digits, or null if it isn't a phone number.
     * `08031234567`, `+234 803 123 4567`, `002348031234567` and `234-0803-123-4567` all become 2348031234567.
     * [defaultCountry] is the calling code used for numbers written with a leading trunk 0.
     */
    fun normalise(raw: String, defaultCountry: String): Long? {
        var s = raw.trim().replace(separators, "")
        s = when {
            s.startsWith("+") -> s.substring(1)
            s.startsWith("00") -> s.substring(2)
            s.startsWith("0") -> defaultCountry + s.substring(1)
            else -> s
        }
        // "234 0803…": people often keep the trunk 0 after the country code.
        if (s.startsWith(defaultCountry + "0")) s = defaultCountry + s.substring(defaultCountry.length + 1)
        if (s.isEmpty() || !s.all(Char::isDigit) || s.length !in 8..15 || s[0] == '0') return null
        val n = s.toLong()
        // Nigerian mobile numbers are always 13 digits (234 + 10).
        if (s.startsWith("234") && s.length != 13) return null
        return n
    }
}

/** A country we can recognise from its calling code. */
data class Country(val iso: String, val callingCode: String)

/**
 * Calling codes for the countries we may route to: Nigeria first, then West and East Africa and the main markets of
 * our customers' diaspora traffic. Adding a country here does not make it sendable; a login must list it and the
 * price book must price it.
 */
object Countries {
    private val byCode: Map<String, String> = mapOf(
        "1" to "US", "7" to "RU", "20" to "EG", "27" to "ZA", "30" to "GR", "31" to "NL", "32" to "BE", "33" to "FR",
        "34" to "ES", "39" to "IT", "41" to "CH", "44" to "GB", "45" to "DK", "46" to "SE", "47" to "NO", "48" to "PL",
        "49" to "DE", "52" to "MX", "55" to "BR", "60" to "MY", "61" to "AU", "62" to "ID", "63" to "PH", "65" to "SG",
        "81" to "JP", "86" to "CN", "90" to "TR", "91" to "IN", "92" to "PK", "212" to "MA", "213" to "DZ",
        "216" to "TN", "220" to "GM", "221" to "SN", "223" to "ML", "225" to "CI", "226" to "BF", "227" to "NE",
        "228" to "TG", "229" to "BJ", "231" to "LR", "232" to "SL", "233" to "GH", "234" to "NG", "235" to "TD",
        "237" to "CM", "240" to "GQ", "241" to "GA", "243" to "CD", "244" to "AO", "250" to "RW", "251" to "ET",
        "254" to "KE", "255" to "TZ", "256" to "UG", "260" to "ZM", "263" to "ZW", "265" to "MW", "267" to "BW",
        "351" to "PT", "353" to "IE", "880" to "BD", "966" to "SA", "971" to "AE",
    )

    /** Longest matching calling code wins (so 234 is Nigeria, not a "2" country). */
    fun of(msisdn: Long): Country? {
        val s = msisdn.toString()
        for (len in 3 downTo 1) {
            if (s.length <= len) continue
            val code = s.substring(0, len)
            byCode[code]?.let { return Country(it, code) }
        }
        return null
    }
}

/** Nigerian mobile networks, the breakdown customers see before they send (decision 2026-12-11). */
enum class Network { MTN, AIRTEL, GLO, NINE_MOBILE, OTHER }

/**
 * Network from the number's prefix. Ported numbers (MNP) keep their old prefix, so this is a best guess used for
 * pricing and the pre-send breakdown; the route that actually carries a message can correct it later.
 */
object NigeriaNetworks {
    private val prefixes: Map<String, Network> = buildMap {
        listOf("703", "706", "803", "806", "810", "813", "814", "816", "903", "906", "913", "916", "704", "7025", "7026")
            .forEach { put(it, Network.MTN) }
        listOf("701", "708", "802", "808", "812", "901", "902", "904", "907", "911", "912").forEach { put(it, Network.AIRTEL) }
        listOf("705", "805", "807", "811", "815", "905", "915").forEach { put(it, Network.GLO) }
        listOf("809", "817", "818", "908", "909").forEach { put(it, Network.NINE_MOBILE) }
    }

    /** The network for a 234 number, OTHER for a Nigerian prefix we don't know, null for other countries. */
    fun of(msisdn: Long): Network? {
        val s = msisdn.toString()
        if (!s.startsWith("234") || s.length != 13) return null
        val national = s.substring(3)
        return prefixes[national.substring(0, 4)] ?: prefixes[national.substring(0, 3)] ?: Network.OTHER
    }
}
