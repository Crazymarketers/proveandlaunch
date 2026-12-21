// Remembers the text of recent client-split parts, so content rules see a long message whole.
package com.proveandlaunch.smsgateway.accept

import com.proveandlaunch.smsgateway.text.Concat
import java.time.Duration
import java.time.Instant

/**
 * Text of the parts of each split message seen in the last 10 minutes, keyed by login, number and reference.
 * Bounded (50,000 messages) and kept in memory only; nothing here is logged.
 */
internal class PartTracker(private val ttl: Duration = Duration.ofMinutes(10), private val maxMessages: Int = 50_000) {
    private class Entry(val firstSeen: Instant, val parts: java.util.TreeMap<Int, String> = java.util.TreeMap())

    private val entries = LinkedHashMap<String, Entry>()

    /** Adds this part and returns all known parts' text in order, joined, for the content check. */
    @Synchronized
    fun textWith(accountId: String, msisdn: Long, concat: Concat, text: String, now: Instant): String {
        val cutoff = now.minus(ttl)
        // Oldest first: drop expired entries, and the oldest when full.
        val it = entries.values.iterator()
        while (it.hasNext()) {
            val e = it.next()
            if (e.firstSeen.isBefore(cutoff) || entries.size > maxMessages) it.remove() else break
        }
        val key = "$accountId|$msisdn|${concat.ref}|${concat.total}"
        val e = entries.getOrPut(key) { Entry(now) }
        e.parts[concat.seq] = text
        if (e.parts.size >= concat.total) entries.remove(key)
        return e.parts.values.joinToString("")
    }
}
