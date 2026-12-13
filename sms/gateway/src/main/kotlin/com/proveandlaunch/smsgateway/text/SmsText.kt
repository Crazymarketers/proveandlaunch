// Reads the bytes of a submitted message and counts the SMS parts it takes, which is what we charge for.
package com.proveandlaunch.smsgateway.text

import kotlin.math.ceil

/** The two alphabets an SMS can use. Which one applies decides how many characters fit in a part. */
enum class SmsAlphabet { GSM7, UCS2 }

/** Part [seq] of [total] of a long message, from the user data header a client added itself. */
data class Concat(val ref: Int, val total: Int, val seq: Int)

/** A decoded message: its text, alphabet and the parts we charge for. */
data class SmsMessage(val text: String, val alphabet: SmsAlphabet, val parts: Int, val concat: Concat?)

/** A data_coding we don't carry (binary, compressed, or unknown). */
class UnsupportedCodingException(message: String) : Exception(message)

/** A client-split part that is bigger than one SMS, or carries impossible part numbers. */
class InvalidPartException(message: String) : Exception(message)

/**
 * GSM 03.38 text handling. Part sizes: GSM-7 160 characters (153 when split), UCS-2 70 (67 when split), the
 * numbers every network uses. Characters in the GSM extension table (€ [ ] { } ^ ~ | \ and form feed) take two.
 */
object SmsText {
    /** The GSM 03.38 basic table, in code order (0x00 is @, 0x1B is the escape to the extension table). */
    private const val BASIC =
        "@£\$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞ\u001BÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?" +
            "¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà"
    private val EXT = mapOf(0x0A to '\u000C', 0x14 to '^', 0x28 to '{', 0x29 to '}', 0x2F to '\\', 0x3C to '[', 0x3D to '~', 0x3E to ']', 0x40 to '|', 0x65 to '€')
    private val basicSet = BASIC.toSet() - '\u001B'
    private val extSet = EXT.values.toSet()

    init { check(BASIC.length == 128) { "GSM table must have 128 entries" } }

    /** GSM-7 when every character is in the GSM tables, otherwise UCS-2. */
    fun alphabetFor(text: String): SmsAlphabet =
        if (text.all { it in basicSet || it in extSet }) SmsAlphabet.GSM7 else SmsAlphabet.UCS2

    /** Parts needed for [text]. Empty text still costs one part if sent. */
    fun parts(text: String): Int = parts(text, alphabetFor(text))

    private fun parts(text: String, alphabet: SmsAlphabet): Int {
        val (units, single, multi) = when (alphabet) {
            SmsAlphabet.GSM7 -> Triple(text.sumOf { if (it in extSet) 2L else 1L }.toInt(), 160, 153)
            // Kotlin strings are UTF-16, so length is already UCS-2 units (an emoji counts two, as on the network).
            SmsAlphabet.UCS2 -> Triple(text.length, 70, 67)
        }
        return if (units <= single) 1 else ceil(units / multi.toDouble()).toInt()
    }

    /** A message built from text (the HTTP API and tests). */
    fun fromString(text: String): SmsMessage {
        val a = alphabetFor(text)
        return SmsMessage(text, a, parts(text, a), null)
    }

    /**
     * Reads what an SMPP client sent. With [hasUdh] the bytes start with a user data header: the client split the
     * message itself, so this submit is exactly one part.
     */
    fun read(bytes: ByteArray, dataCoding: Int, hasUdh: Boolean): SmsMessage {
        if (!hasUdh) {
            val text = decode(bytes, dataCoding)
            val a = alphabetFor(text)
            return SmsMessage(text, a, parts(text, a), null)
        }
        if (bytes.isEmpty()) throw UnsupportedCodingException("empty message with a header flag")
        val udhl = bytes[0].toInt() and 0xFF
        if (udhl + 1 > bytes.size) throw UnsupportedCodingException("header longer than the message")
        val text = decode(bytes.copyOfRange(udhl + 1, bytes.size), dataCoding)
        // A part the client split itself is charged as one part, so it must really fit in one SMS: 140 octets of
        // user data including the header (finding S-016: without this a 20,000-character part cost one part).
        val alphabet = alphabetFor(text)
        val headerOctets = udhl + 1
        val fits = when (alphabet) {
            SmsAlphabet.GSM7 -> {
                val septets = text.sumOf { if (it in extSet) 2L else 1L }
                // GSM-7 packs septets after the header, padded to a septet boundary.
                septets <= (140 * 8 - headerOctets * 8) / 7
            }
            SmsAlphabet.UCS2 -> text.length * 2 <= 140 - headerOctets
        }
        if (!fits) throw InvalidPartException("a part with its own header must fit in one SMS")
        val concat = readConcat(bytes, udhl)
        if (concat != null && (concat.total < 1 || concat.seq < 1 || concat.seq > concat.total)) {
            throw InvalidPartException("part ${concat.seq} of ${concat.total} is not a valid part number")
        }
        return SmsMessage(text, alphabet, 1, concat)
    }

    private fun readConcat(bytes: ByteArray, udhl: Int): Concat? {
        var i = 1
        while (i + 1 <= udhl) {
            val iei = bytes[i].toInt() and 0xFF
            val len = bytes[i + 1].toInt() and 0xFF
            val d = i + 2
            if (d + len > udhl + 1) return null
            fun b(k: Int) = bytes[d + k].toInt() and 0xFF
            if (iei == 0x00 && len == 3) return Concat(b(0), b(1), b(2))
            if (iei == 0x08 && len == 4) return Concat((b(0) shl 8) or b(1), b(2), b(3))
            i = d + len
        }
        return null
    }

    /**
     * Decodes by SMPP data_coding: 0 SMSC default (GSM-7, one septet per byte), 1 IA5/ASCII, 3 Latin-1, 8 UCS-2,
     * plus the GSM "message class" groups that use those alphabets. Anything else is refused: we can't check binary
     * content against the blocked-words rules, so we don't carry it.
     */
    fun decode(bytes: ByteArray, dataCoding: Int): String {
        val dc = dataCoding and 0xFF
        // 0x10-0x13: "general data coding" with a message class; bits 2-3 give the alphabet (00 GSM, 10 UCS-2).
        val generalGsm = (dc and 0xFC) == 0x10
        val generalUcs2 = (dc and 0xFC) == 0x18
        // 0xF0-0xF3: "message class" group with the GSM alphabet (bit 2 clear).
        val classGsm = (dc and 0xFC) == 0xF0
        return when {
            dc == 0x00 || generalGsm || classGsm -> gsm(bytes)
            dc == 0x01 -> bytes.toString(Charsets.US_ASCII)
            dc == 0x03 -> bytes.toString(Charsets.ISO_8859_1)
            dc == 0x08 || generalUcs2 -> {
                if (bytes.size % 2 != 0) throw UnsupportedCodingException("UCS-2 text with an odd number of bytes")
                bytes.toString(Charsets.UTF_16BE)
            }
            else -> throw UnsupportedCodingException("data_coding 0x${dc.toString(16)} is not supported")
        }
    }

    private fun gsm(bytes: ByteArray): String {
        val sb = StringBuilder(bytes.size)
        var i = 0
        while (i < bytes.size) {
            val c = bytes[i].toInt() and 0xFF
            if (c > 0x7F) throw UnsupportedCodingException("byte 0x${c.toString(16)} is not GSM-7; send UCS-2 (data_coding 8)")
            if (c == 0x1B && i + 1 < bytes.size) {
                val e = bytes[i + 1].toInt() and 0xFF
                sb.append(EXT[e] ?: ' ')
                i += 2
                continue
            }
            sb.append(BASIC[c])
            i++
        }
        return sb.toString()
    }
}
