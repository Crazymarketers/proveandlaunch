// Reads the JSON bodies the HTTP API accepts. Hand-written and strict (sms/guidelines/security.md 7-8) so the gateway
// needs no JSON library: limits on depth, string length, item counts and duplicate keys are checked as it reads, and
// anything that isn't exactly RFC 8259 JSON is refused. The body's size is capped before it is read.
package com.proveandlaunch.smsgateway.http

/** A body that isn't JSON we accept. The message is safe to show to the client (it never echoes their data). */
class JsonError(message: String) : Exception(message)

/**
 * Parses [text] into maps (String keys, in order), lists, strings, Long or Double numbers, booleans and null.
 * [maxDepth] nesting, [maxString] characters a string, [maxItems] entries an array or object.
 */
class JsonReader(private val text: String, private val maxDepth: Int = 6, private val maxString: Int = 10_000, private val maxItems: Int = 1_000) {
    private var i = 0

    fun read(): Any? {
        val v = value(0)
        space()
        if (i != text.length) throw JsonError("unexpected text after the JSON value")
        return v
    }

    private fun value(depth: Int): Any? {
        if (depth > maxDepth) throw JsonError("nested too deeply")
        space()
        if (i >= text.length) throw JsonError("unexpected end of JSON")
        return when (val c = text[i]) {
            '{' -> obj(depth)
            '[' -> arr(depth)
            '"' -> str()
            't' -> word("true", true)
            'f' -> word("false", false)
            'n' -> word("null", null)
            else -> if (c == '-' || c in '0'..'9') num() else throw JsonError("unexpected character")
        }
    }

    private fun obj(depth: Int): Map<String, Any?> {
        i++
        val out = LinkedHashMap<String, Any?>()
        space()
        if (peek() == '}') { i++; return out }
        while (true) {
            space()
            if (peek() != '"') throw JsonError("expected a field name")
            val k = str()
            // A repeated field could make two readers of the same body disagree, so it is refused.
            if (out.containsKey(k)) throw JsonError("field \"${k.take(40)}\" given twice")
            space(); expect(':')
            out[k] = value(depth + 1)
            if (out.size > maxItems) throw JsonError("too many fields")
            space()
            when (next()) { ',' -> continue; '}' -> return out; else -> throw JsonError("expected , or }") }
        }
    }

    private fun arr(depth: Int): List<Any?> {
        i++
        val out = ArrayList<Any?>()
        space()
        if (peek() == ']') { i++; return out }
        while (true) {
            out += value(depth + 1)
            if (out.size > maxItems) throw JsonError("too many items in a list")
            space()
            when (next()) { ',' -> continue; ']' -> return out; else -> throw JsonError("expected , or ]") }
        }
    }

    private fun str(): String {
        expect('"')
        val sb = StringBuilder()
        while (true) {
            if (i >= text.length) throw JsonError("unfinished string")
            val c = text[i++]
            when {
                c == '"' -> return sb.toString().also(::checkSurrogates)
                c == '\\' -> {
                    if (i >= text.length) throw JsonError("unfinished string")
                    when (val e = text[i++]) {
                        '"' -> sb.append('"'); '\\' -> sb.append('\\'); '/' -> sb.append('/')
                        'b' -> sb.append('\b'); 'f' -> sb.append('\u000C'); 'n' -> sb.append('\n'); 'r' -> sb.append('\r'); 't' -> sb.append('\t')
                        'u' -> {
                            // Exactly four hex digits (toIntOrNull alone takes "+1ab"), finding S-058.
                            val hex = if (i + 4 <= text.length) text.substring(i, i + 4) else throw JsonError("bad \\u escape")
                            if (!hex.all { it in '0'..'9' || it in 'a'..'f' || it in 'A'..'F' }) throw JsonError("bad \\u escape")
                            sb.append(hex.toInt(16).toChar()); i += 4
                        }
                        else -> throw JsonError("bad escape \\$e")
                    }
                }
                c < ' ' -> throw JsonError("control character in a string")
                else -> sb.append(c)
            }
            if (sb.length > maxString) throw JsonError("string too long")
        }
    }

    /** Refuses a lone half of a surrogate pair (S-058): it is not text, and would break encoding the message later. */
    private fun checkSurrogates(s: String) {
        var k = 0
        while (k < s.length) {
            val ch = s[k]
            if (Character.isHighSurrogate(ch) && k + 1 < s.length && Character.isLowSurrogate(s[k + 1])) { k += 2; continue }
            if (Character.isSurrogate(ch)) throw JsonError("unpaired surrogate in a string")
            k++
        }
    }

    private fun num(): Any {
        val start = i
        if (peek() == '-') i++
        if (peek() == '0') i++ else if (peek() in '1'..'9') { while (peek() in '0'..'9') i++ } else throw JsonError("bad number")
        var frac = false
        if (peek() == '.') { frac = true; i++; if (peek() !in '0'..'9') throw JsonError("bad number"); while (peek() in '0'..'9') i++ }
        if (peek() == 'e' || peek() == 'E') { frac = true; i++; if (peek() == '+' || peek() == '-') i++; if (peek() !in '0'..'9') throw JsonError("bad number"); while (peek() in '0'..'9') i++ }
        val s = text.substring(start, i)
        if (s.length > 40) throw JsonError("number too long")
        return if (frac) s.toDouble() else s.toLongOrNull() ?: throw JsonError("number too large")
    }

    private fun word(w: String, v: Any?): Any? {
        if (!text.startsWith(w, i)) throw JsonError("unexpected word")
        i += w.length
        return v
    }

    private fun space() { while (i < text.length && text[i] in " \t\r\n") i++ }
    private fun peek(): Char = if (i < text.length) text[i] else '\u0000'
    private fun next(): Char = if (i < text.length) text[i++] else throw JsonError("unexpected end of JSON")
    private fun expect(c: Char) { if (peek() != c) throw JsonError("expected $c"); i++ }
}
