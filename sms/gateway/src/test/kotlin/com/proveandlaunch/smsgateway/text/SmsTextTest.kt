// Tests for reading the message bytes a client sends and counting the SMS parts we charge for.
package com.proveandlaunch.smsgateway.text

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class SmsTextTest {
    @Test fun `plain GSM text fits 160 characters in one part, then 153 per part`() {
        assertEquals(SmsAlphabet.GSM7, SmsText.alphabetFor("Hello"))
        assertEquals(1, SmsText.parts("a".repeat(160)))
        assertEquals(2, SmsText.parts("a".repeat(161)))
        assertEquals(2, SmsText.parts("a".repeat(306)))
        assertEquals(3, SmsText.parts("a".repeat(307)))
    }

    @Test fun `GSM extension characters count as two`() {
        // € [ ] { } ^ ~ | \ need an escape septet, so 80 of them fill one part.
        assertEquals(1, SmsText.parts("€".repeat(80)))
        assertEquals(2, SmsText.parts("€".repeat(81)))
    }

    @Test fun `any character outside GSM switches to UCS2 at 70 then 67 per part`() {
        assertEquals(SmsAlphabet.UCS2, SmsText.alphabetFor("Ẹ ku aaro"))
        assertEquals(1, SmsText.parts("ẹ".repeat(70)))
        assertEquals(2, SmsText.parts("ẹ".repeat(71)))
        assertEquals(2, SmsText.parts("ẹ".repeat(134)))
        assertEquals(3, SmsText.parts("ẹ".repeat(135)))
    }

    @Test fun `emoji take two UCS2 units each`() {
        assertEquals(1, SmsText.parts("😀".repeat(35)))
        assertEquals(2, SmsText.parts("😀".repeat(36)))
    }

    @Test fun `default-alphabet bytes decode as GSM 03_38 septets`() {
        // 0x00 is @, 0x02 is $, 0x1B 0x65 is €.
        assertEquals("@\$€ok", SmsText.decode(byteArrayOf(0x00, 0x02, 0x1B, 0x65, 'o'.code.toByte(), 'k'.code.toByte()), dataCoding = 0))
    }

    @Test fun `UCS2 and Latin-1 bytes decode`() {
        assertEquals("Ẹ", SmsText.decode("Ẹ".toByteArray(Charsets.UTF_16BE), dataCoding = 8))
        assertEquals("café", SmsText.decode("café".toByteArray(Charsets.ISO_8859_1), dataCoding = 3))
    }

    @Test fun `binary and unknown codings are refused`() {
        assertFailsWith<UnsupportedCodingException> { SmsText.decode(byteArrayOf(1, 2), dataCoding = 4) }
    }

    @Test fun `a part with its own header must fit in one SMS (S-016)`() {
        val udh = byteArrayOf(0x05, 0x00, 0x03, 0x42, 0x02, 0x01)
        assertFailsWith<InvalidPartException> { SmsText.read(udh + "a".repeat(154).toByteArray(), dataCoding = 0, hasUdh = true) }
        assertFailsWith<InvalidPartException> { SmsText.read(byteArrayOf(0) + "a".repeat(20_000).toByteArray(), dataCoding = 0, hasUdh = true) }
        assertFailsWith<InvalidPartException> { SmsText.read(udh + "ẹ".repeat(68).toByteArray(Charsets.UTF_16BE), dataCoding = 8, hasUdh = true) }
        assertEquals(1, SmsText.read(udh + "ẹ".repeat(67).toByteArray(Charsets.UTF_16BE), dataCoding = 8, hasUdh = true).parts)
    }

    @Test fun `impossible part numbers are refused`() {
        assertFailsWith<InvalidPartException> { SmsText.read(byteArrayOf(0x05, 0x00, 0x03, 0x42, 0x00, 0x01) + "a".toByteArray(), 0, true) }
        assertFailsWith<InvalidPartException> { SmsText.read(byteArrayOf(0x05, 0x00, 0x03, 0x42, 0x02, 0x03) + "a".toByteArray(), 0, true) }
    }

    @Test fun `a part that carries its own header is one part`() {
        // UDH for part 1 of 2, reference 0x42, then text.
        val udh = byteArrayOf(0x05, 0x00, 0x03, 0x42, 0x02, 0x01)
        val msg = SmsText.read(udh + "a".repeat(153).toByteArray(), dataCoding = 0, hasUdh = true)
        assertEquals(1, msg.parts)
        assertEquals("a".repeat(153), msg.text)
        assertEquals(Concat(ref = 0x42, total = 2, seq = 1), msg.concat)
    }

    @Test fun `parts are counted by the same cutting that sends them, so an extension character is never split (S-047)`() {
        val text = "a".repeat(152) + "€" + "a".repeat(152)
        val msg = SmsText.fromString(text)
        assertEquals(3, msg.parts)
        assertEquals(msg.parts, SmsText.encodeParts(msg, 1).size)
    }
}
