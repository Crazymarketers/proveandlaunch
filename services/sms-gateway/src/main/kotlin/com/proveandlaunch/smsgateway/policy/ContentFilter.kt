// The blocked-words and blocked-links check, run before a message is accepted so a refused message is never charged.
package com.proveandlaunch.smsgateway.policy

import com.proveandlaunch.smsgateway.MessageClass

/** What a rule does when it matches. Declared mildest first; the strictest match wins. */
enum class RuleLevel { ALLOW, WARN, HOLD, BLOCK }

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
)

/** The outcome: the strictest level matched and the rule that caused it (shown to the super admin, not the client). */
data class FilterResult(val level: RuleLevel, val rule: ContentRule?)

/**
 * Checks text against the rules. Built from the BetaSMS walkthrough lesson (2026-12-12): real platforms keep long
 * word lists, and spammers dodge them with "l0an" and "B.E.T". There is no official NCC word list, so the list is
 * ours to keep, per country and network, in the console.
 */
class ContentFilter(rules: List<ContentRule>) {
    private val words = rules.filter { !it.isUrl }.map { it to tokens(it.phrase) }.filter { it.second.isNotEmpty() }
    private val links = rules.filter { it.isUrl }.map { it to it.phrase.lowercase() }

    /** Links to a bare IP address are a phishing pattern on every route; they are always blocked. */
    private val ipLink = Regex("""https?://\d{1,3}(\.\d{1,3}){3}""", RegexOption.IGNORE_CASE)
    private val ipLinkRule = ContentRule("link to an IP address", RuleLevel.BLOCK, isUrl = true)

    fun check(text: String, messageClass: MessageClass): FilterResult {
        var best = FilterResult(RuleLevel.ALLOW, null)
        fun consider(rule: ContentRule) {
            if (messageClass in rule.classes && rule.level > best.level) best = FilterResult(rule.level, rule)
        }
        if (ipLink.containsMatchIn(text)) consider(ipLinkRule)
        val lower = text.lowercase()
        for ((rule, needle) in links) if (lower.contains(needle)) consider(rule)
        val t = tokens(text)
        for ((rule, phrase) in words) if (containsRun(t, phrase)) consider(rule)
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
