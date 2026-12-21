// The blocked-words and blocked-links check, run before a message is accepted so a refused message is never charged.
package com.proveandlaunch.smsgateway.policy

import com.proveandlaunch.smsgateway.MessageClass

/**
 * What a rule does when it matches. Declared mildest first; the strictest match wins.
 * SPAM (the super admin's spam words, migration 0093): the message is accepted and charged but never sent. It ranks
 * above HOLD because it is final (there is nothing to review), and below BLOCK, which refuses the message outright.
 */
enum class RuleLevel { ALLOW, WARN, HOLD, SPAM, BLOCK }

/**
 * One content rule set by the super admin.
 * Word rules match whole words after normalising (case, look-alike digits, s.p.a.c.e.d letters).
 * Link rules ([isUrl]) match anywhere in the lower-cased text, for domains and shorteners.
 */
data class ContentRule(
    val phrase: String,
    val level: RuleLevel,
    val classes: Set<MessageClass> = MessageClass.entries.toSet(),
    val isUrl: Boolean = false,
    /** Checked against the sender name instead of the text (a super admin "sender" rule), finding S-040. */
    val forSender: Boolean = false,
)

/** The outcome: the strictest level matched and the rule that caused it (shown to the super admin, not the client). */
data class FilterResult(val level: RuleLevel, val rule: ContentRule?)

/**
 * Checks text against the rules. From sms/design/lessons-from-current-platform.md: real platforms keep long
 * word lists, and spammers dodge them with "l0an" and "B.E.T". There is no official NCC word list, so the list is
 * ours to keep, per country and network, in the console.
 */
class ContentFilter(rules: List<ContentRule>) {
    /** The rules compiled once; swapped whole by [replace] so a check never sees half a list. */
    private class Compiled(rules: List<ContentRule>) {
        val words = rules.filter { !it.isUrl && !it.forSender }.map { it to tokens(it.phrase) }.filter { it.second.isNotEmpty() }
        val links = rules.filter { it.isUrl && !it.forSender }.map { it to it.phrase.lowercase() }
        val senders = rules.filter { it.forSender }.map { it to tokens(it.phrase).joinToString("") }.filter { it.second.isNotEmpty() }
    }
    @Volatile private var compiled = Compiled(rules)

    /** Swaps in a fresh rule list (the super admin changed the rules; reloaded on a timer in database mode). */
    fun replace(rules: List<ContentRule>) { compiled = Compiled(rules) }

    /**
     * Checks a sender name against the sender rules: the rule's letters and digits anywhere in the name, after the
     * same look-alike mapping, so "B4NK" matches a rule for "bank".
     */
    fun checkSender(sender: String, messageClass: MessageClass): FilterResult {
        val name = tokens(sender).joinToString("")
        var best = FilterResult(RuleLevel.ALLOW, null)
        for ((rule, needle) in compiled.senders)
            if (messageClass in rule.classes && rule.level > best.level && name.contains(needle)) best = FilterResult(rule.level, rule)
        return best
    }

    /** Links to a bare IP address are a phishing pattern on every route; they are always blocked. */
    private val ipLink = Regex("""https?://\d{1,3}(\.\d{1,3}){3}""", RegexOption.IGNORE_CASE)
    private val ipLinkRule = ContentRule("link to an IP address", RuleLevel.BLOCK, isUrl = true)

    fun check(text: String, messageClass: MessageClass): FilterResult {
        var best = FilterResult(RuleLevel.ALLOW, null)
        fun consider(rule: ContentRule) {
            if (messageClass in rule.classes && rule.level > best.level) best = FilterResult(rule.level, rule)
        }
        if (ipLink.containsMatchIn(text)) consider(ipLinkRule)
        val c = compiled
        val lower = text.lowercase()
        for ((rule, needle) in c.links) if (lower.contains(needle)) consider(rule)
        val t = tokens(text)
        for ((rule, phrase) in c.words) if (containsRun(t, phrase)) consider(rule)
        return best
    }

    private fun containsRun(hay: List<String>, needle: List<String>): Boolean {
        if (needle.size > hay.size) return false
        outer@ for (i in 0..hay.size - needle.size) {
            for (j in needle.indices) if (hay[i + j] != needle[j]) continue@outer
            return true
        }
        return false
    }

    private companion object {
        /** Look-alike characters spammers use to dodge word lists. */
        val leet = mapOf('0' to 'o', '1' to 'i', '3' to 'e', '4' to 'a', '5' to 's', '7' to 't', '@' to 'a', '$' to 's')

        /**
         * Lower-cases, maps look-alikes, splits on anything that isn't a letter or digit, then joins runs of single
         * characters ("b.e.t.9.j.a" becomes "bet9ja"). The same function runs on rules and texts, so they line up.
         */
        fun tokens(text: String): List<String> {
            val mapped = text.lowercase().map { leet[it] ?: it }.joinToString("")
            val raw = mapped.split(Regex("""[^\p{L}\p{N}]+""")).filter { it.isNotEmpty() }
            val out = ArrayList<String>(raw.size)
            val run = StringBuilder()
            for (tok in raw) {
                if (tok.length == 1) { run.append(tok); continue }
                if (run.isNotEmpty()) { out += run.toString(); run.clear() }
                out += tok
            }
            if (run.isNotEmpty()) out += run.toString()
            return out
        }
    }
}
