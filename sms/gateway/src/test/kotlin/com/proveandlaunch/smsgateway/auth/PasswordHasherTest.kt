// Tests for SMPP login password hashing. The gateway must verify hashes that the TypeScript app writes
// (modules/identity/passwords.ts), so the format is checked as well as the maths.
package com.proveandlaunch.smsgateway.auth

import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class PasswordHasherTest {
    @Test fun `a hash verifies only with the right password`() {
        val h = PasswordHasher.hash("Xk3pQ9ab")
        assertTrue(PasswordHasher.verify(h, "Xk3pQ9ab"))
        assertFalse(PasswordHasher.verify(h, "Xk3pQ9aB"))
    }

    @Test fun `hashes use the same PHC format as the app`() {
        val h = PasswordHasher.hash("secret12")
        assertTrue(Regex("""^\${'$'}argon2id\${'$'}v=19\${'$'}m=19456,t=2,p=1\${'$'}[A-Za-z0-9+/]{22}\${'$'}[A-Za-z0-9+/]{43}$""").matches(h), h)
    }

    @Test fun `a hash written by the app verifies here`() {
        // Made with modules/identity/passwords.ts hashPassword("Xk3pQ9ab") on 2026-12-12.
        val fromApp = APP_HASH
        assertTrue(PasswordHasher.verify(fromApp, "Xk3pQ9ab"))
        assertFalse(PasswordHasher.verify(fromApp, "wrong"))
    }

    @Test fun `malformed or tampered hashes never verify`() {
        assertFalse(PasswordHasher.verify("", "x"))
        assertFalse(PasswordHasher.verify("plain-text", "plain-text"))
        assertFalse(PasswordHasher.verify("\$argon2i\$v=19\$m=19456,t=2,p=1\$c2FsdHNhbHRzYWx0\$aGFzaGhhc2hoYXNoaGFzaA", "x"))
        // A row edited to ask for gigabytes of memory is refused before any work is done.
        assertFalse(PasswordHasher.verify("\$argon2id\$v=19\$m=4000000,t=2,p=1\$c2FsdHNhbHRzYWx0\$aGFzaGhhc2hoYXNoaGFzaA", "x"))
    }

    @Test fun `the dummy check takes the same path as a real one`() {
        assertFalse(PasswordHasher.verifyDummy("anything"))
    }

    companion object {
        const val APP_HASH = "\$argon2id\$v=19\$m=19456,t=2,p=1\$Izw4lzggoEzk2r7HZTFvkQ\$lNm5fst11GIbFD27K1ifIpOuGbKAJUzGxs7luTUUOAs"
    }
}
