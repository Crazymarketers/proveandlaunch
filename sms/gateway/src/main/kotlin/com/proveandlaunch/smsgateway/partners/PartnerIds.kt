// Partner message ids, made comparable (finding S-042). Some partners give an id in decimal on submit and report it in
// hex, or the reverse. Guessing both ways could match a report to the wrong message, even another business's, so each
// partner has one stated rule (partners.report_id_format) and both sides are turned into one form by that rule. The
// lookup is then exact, in memory and in the database alike.
package com.proveandlaunch.smsgateway.partners

object PartnerIds {
    /**
     * Whether [id] can be stored and matched: 1 to 65 printable ASCII characters (the SMPP limit, and the column's),
     * no spaces or control bytes (finding S-050). Anything else is refused before it reaches the database.
     */
    fun valid(id: String): Boolean = id.length in 1..65 && id.all { it.code in 0x21..0x7E }

    /** The form we store for an id a partner gave on submit. */
    fun fromSubmit(format: String, id: String): String = when (format) {
        // Reported as decimal later, which we turn into lower-case hex, so the stored hex is lower case too.
        "hex_to_dec" -> id.lowercase()
        else -> id
    }

    /** The stored form of the id in a partner's report, or null when the report's id can't be in that form. */
    fun fromReport(format: String, id: String): String? = when (format) {
        "dec_to_hex" -> id.toLongOrNull(16)?.takeIf { it >= 0 && id.length <= 15 }?.toString()
        "hex_to_dec" -> id.takeIf { it.length <= 19 && it.all(Char::isDigit) }?.toLongOrNull()?.let(java.lang.Long::toHexString)
        else -> id
    }
}
