// The gateway refuses database settings that would leak its password or talk to a remote database without checking
// who it is talking to (findings S-038, S-039).
package com.proveandlaunch.smsgateway.db

import kotlin.test.Test
import kotlin.test.assertFailsWith

class DbUrlTest {
    @Test fun `a remote database needs verify-full`() {
        checkUrl("jdbc:postgresql://db.example.test:5432/app?sslmode=verify-full")
        assertFailsWith<IllegalArgumentException> { checkUrl("jdbc:postgresql://db.example.test:5432/app") }
        assertFailsWith<IllegalArgumentException> { checkUrl("jdbc:postgresql://db.example.test:5432/app?sslmode=require") }
    }

    @Test fun `this machine may skip TLS`() {
        checkUrl("jdbc:postgresql://localhost:54329/app")
        checkUrl("jdbc:postgresql://127.0.0.1/app")
        checkUrl("jdbc:postgresql://[::1]:5432/app")
    }

    @Test fun `no password in the URL`() {
        assertFailsWith<IllegalArgumentException> { checkUrl("jdbc:postgresql://localhost/app?user=x&password=y") }
        assertFailsWith<IllegalArgumentException> { checkUrl("jdbc:postgresql://x:y@localhost/app") }
        assertFailsWith<IllegalArgumentException> { checkUrl("postgres://localhost/app") }
    }
}
