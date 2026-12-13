// The gateway hand-writes the JSON it sends to the database, so these prove a customer's sender name or reference
// can't break out of its string and change another field.
package com.proveandlaunch.smsgateway.db

import kotlin.test.Test
import kotlin.test.assertEquals

class JsonTest {
    @Test fun `escapes quotes, backslashes and control characters`() {
        assertEquals("\"a\\\"b\\\\c\\u000a\\u2028\"", jsonString("a\"b\\c\n "))
    }

    @Test fun `writes numbers, booleans and null as themselves`() {
        assertEquals("{\"n\":5,\"b\":true,\"x\":null,\"s\":\"5\"}", jsonObject(mapOf("n" to 5, "b" to true, "x" to null, "s" to "5")))
    }

    @Test fun `an injected field stays inside its string`() {
        val out = jsonObject(mapOf("sender" to "x\",\"tenant_id\":\"evil"))
        assertEquals("{\"sender\":\"x\\\",\\\"tenant_id\\\":\\\"evil\"}", out)
    }
}
