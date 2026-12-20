// Structured event log for the gateway: who bound, who was refused and why. One JSON object per line on stdout,
// which the host collects (Twelve-Factor: logs are an event stream).
package com.proveandlaunch.smsgateway.ops

import java.time.Clock
import java.util.Collections

/**
 * Where gateway events go. Never pass passwords, message text or phone numbers (use [Fingerprint] for numbers):
 * personal data stays out of logs (shared rules, Security).
 */
interface AuditSink {
    fun record(event: String, fields: Map<String, Any?> = emptyMap())
}

/** Builds the JSON line. Values are strings, numbers or booleans; anything else is written as a string. */
internal fun auditLine(clock: Clock, event: String, fields: Map<String, Any?>): String {
    val sb = StringBuilder("{\"ts\":\"").append(clock.instant()).append("\",\"event\":").append(json(event))
    for ((k, v) in fields) {
        sb.append(',').append(json(k)).append(':')
        when (v) {
            null -> sb.append("null")
            is Number, is Boolean -> sb.append(v.toString())
            else -> sb.append(json(v.toString()))
        }
    }
    return sb.append('}').toString()
}

private fun json(s: String): String {
    val sb = StringBuilder("\"")
    for (c in s) when {
        c == '"' -> sb.append("\\\"")
        c == '\\' -> sb.append("\\\\")
        c < ' ' -> sb.append("\\u%04x".format(c.code))
        else -> sb.append(c)
    }
    return sb.append('"').toString()
}

/** Production sink: JSON lines on stdout. */
class StdoutAuditSink(private val clock: Clock) : AuditSink {
    override fun record(event: String, fields: Map<String, Any?>) = println(auditLine(clock, event, fields))
}

/** Test sink: keeps the lines so tests can check what was (and wasn't) logged. */
class MemoryAuditSink(private val clock: Clock = Clock.systemUTC()) : AuditSink {
    private val lines = Collections.synchronizedList(mutableListOf<String>())
    override fun record(event: String, fields: Map<String, Any?>) { lines += auditLine(clock, event, fields) }
    fun events(): List<String> = synchronized(lines) { lines.toList() }
}
