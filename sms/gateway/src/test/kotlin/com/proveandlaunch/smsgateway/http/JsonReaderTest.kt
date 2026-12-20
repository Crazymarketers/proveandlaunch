// The API's JSON reader: exactly RFC 8259, within limits (sms/guidelines/security.md 7-8).
package com.proveandlaunch.smsgateway.http

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class JsonReaderTest {
    @Test fun `reads objects, lists, strings with escapes, numbers, booleans and null`() {
        assertEquals(mapOf("a" to listOf(1L, -2L, 1.5, true, false, null), "s" to "é\n\"\u00e9"),
            JsonReader("""{ "a": [1, -2, 1.5, true, false, null], "s": "é\n\"\u00e9" }""").read())
    }

    @Test fun `refuses anything that isn't strict JSON or is too big`() {
        for (bad in listOf("", "{", "{\"a\":1,}", "[1,]", "{'a':1}", "01", "1.", "\"\u0001\"", "\"\\x\"", "nul", "{} x", "{\"a\":1,\"a\":2}",
            "9".repeat(41), "99999999999999999999",
            // S-058: exactly four hex digits, and no lone half of a surrogate pair.
            "\"\\u+1ab\"", "\"\\u-001\"", "\"\\uD800\"", "\"\\uDE00x\""))
            assertFailsWith<JsonError>(bad) { JsonReader(bad).read() }
        assertFailsWith<JsonError> { JsonReader("[".repeat(10) + "]".repeat(10), maxDepth = 6).read() }
        assertFailsWith<JsonError> { JsonReader("\"" + "a".repeat(11) + "\"", maxString = 10).read() }
        assertFailsWith<JsonError> { JsonReader((1..5).joinToString(",", "[", "]"), maxItems = 4).read() }
        assertEquals("\uD83D\uDE00", JsonReader("\"\\uD83D\\uDE00\"").read())
    }
}
