// The little JSON the gateway sends to the database functions. Hand-written so the gateway needs no JSON library;
// values are only strings, numbers, booleans and null, and every string is escaped.
package com.proveandlaunch.smsgateway.db

/** Writes a flat JSON object. Strings are escaped per RFC 8259, so a sender name or reference can't break out. */
internal fun jsonObject(fields: Map<String, Any?>): String = fields.entries.joinToString(",", "{", "}") { (k, v) -> "${jsonString(k)}:${jsonValue(v)}" }

/** Writes a JSON array of flat objects. */
internal fun jsonArray(items: List<Map<String, Any?>>): String = items.joinToString(",", "[", "]") { jsonObject(it) }

private fun jsonValue(v: Any?): String = when (v) {
    null -> "null"
    is Boolean -> v.toString()
    is Int, is Long -> v.toString()
    else -> jsonString(v.toString())
}

internal fun jsonString(s: String): String = buildString(s.length + 2) {
    append('"')
    for (ch in s) when {
        ch == '"' -> append("\\\"")
        ch == '\\' -> append("\\\\")
        ch < ' ' || ch == ' ' || ch == ' ' -> append("\\u%04x".format(ch.code))
        else -> append(ch)
    }
    append('"')
}
