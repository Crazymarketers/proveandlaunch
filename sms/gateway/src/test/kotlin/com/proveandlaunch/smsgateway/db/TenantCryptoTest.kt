// Proves the gateway encrypts texts exactly as the app does, so the app can show a business its own texts and the
// gateway can read the app's. The vector below was made by the app's encryptForTenant (shared/security/crypto.ts).
package com.proveandlaunch.smsgateway.db

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotEquals

class TenantCryptoTest {
    private val master = ByteArray(32) { 7 }
    private val tenant = "11111111-2222-3333-4444-555555555555"
    private val ref = "0123456789abcdef"
    /** The app's recordings salt: the vector shows the format matches encryptForTenant byte for byte. */
    private val APP_SALT = "proveandlaunch-recordings-v1"
    private val fromApp = "v1.AQEBAQEBAQEBAQEB.Ft3Wp4XqabcQSF1vfYcn6G0EXThjUQ.DvRYa497JvhcbZaN-BdaEQ"

    @Test fun `opens a text the app encrypted`() {
        assertEquals("Your order shipped ✓", TenantCrypto(master, APP_SALT).decrypt(tenant, ref, fromApp))
    }

    @Test fun `round trips and uses a fresh iv every time`() {
        val c = TenantCrypto(master, APP_SALT)
        val a = c.encrypt(tenant, ref, "hello")
        assertNotEquals(a, c.encrypt(tenant, ref, "hello"))
        assertEquals("hello", c.decrypt(tenant, ref, a))
    }

    @Test fun `refuses another business, another message or a changed byte`() {
        val c = TenantCrypto(master, APP_SALT)
        assertFailsWith<Exception> { c.decrypt("99999999-2222-3333-4444-555555555555", ref, fromApp) }
        assertFailsWith<Exception> { c.decrypt(tenant, "fedcba9876543210", fromApp) }
        val tampered = fromApp.replace("Ft3W", "Ft3X")
        assertFailsWith<Exception> { c.decrypt(tenant, ref, tampered) }
        assertFailsWith<IllegalArgumentException> { c.decrypt(tenant, ref, "v2.a.b.c") }
    }

    @Test fun `the SMS key opens SMS texts only, not data under the app's recordings salt (S-034)`() {
        assertFailsWith<Exception> { TenantCrypto(master).decrypt(tenant, ref, fromApp) }
    }

    @Test fun `needs a 32 byte key`() {
        assertFailsWith<IllegalArgumentException> { TenantCrypto(ByteArray(16)) }
    }
}
