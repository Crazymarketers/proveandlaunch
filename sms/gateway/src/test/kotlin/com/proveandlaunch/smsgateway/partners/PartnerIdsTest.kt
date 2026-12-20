// Partner ids in one stated form per partner, never guessed (findings S-042, S-050).
package com.proveandlaunch.smsgateway.partners

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class PartnerIdsTest {
    @Test fun `each partner's rule turns report ids into the stored form, and only that rule`() {
        assertEquals("1234", PartnerIds.fromReport("same", "1234"))
        assertEquals("1234", PartnerIds.fromReport("dec_to_hex", "4d2"))
        assertEquals("4d2", PartnerIds.fromReport("hex_to_dec", "1234"))
        assertEquals("4d2", PartnerIds.fromSubmit("hex_to_dec", "4D2"))
        assertEquals("4D2", PartnerIds.fromSubmit("same", "4D2"))
        assertNull(PartnerIds.fromReport("hex_to_dec", "4d2"))
        assertNull(PartnerIds.fromReport("dec_to_hex", "xyz"))
    }

    @Test fun `ids that can't be stored are refused`() {
        assertTrue(PartnerIds.valid("abc-123"))
        assertFalse(PartnerIds.valid(""))
        assertFalse(PartnerIds.valid("a".repeat(66)))
        assertFalse(PartnerIds.valid("ab\u0000c"))
        assertFalse(PartnerIds.valid("ab c"))
    }
}
