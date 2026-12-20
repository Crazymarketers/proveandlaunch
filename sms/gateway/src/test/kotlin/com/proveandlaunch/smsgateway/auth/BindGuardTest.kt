// Tests for failed-login lockout and the per-login limit on open connections.
package com.proveandlaunch.smsgateway.auth

import com.proveandlaunch.smsgateway.FakeClock
import java.time.Duration
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class BindGuardTest {
    @Test fun `five failures from one address lock it for the lockout period`() {
        val clock = FakeClock()
        val guard = BindGuard(maxFailures = 5, window = Duration.ofMinutes(15), clock = clock)
        repeat(5) { assertFalse(guard.isLocked("1.2.3.4", "acme")); guard.recordFailure("1.2.3.4", "acme") }
        assertTrue(guard.isLocked("1.2.3.4", "acme"))
        assertTrue(guard.isLocked("1.2.3.4", "other"), "the address is locked for every login")
        clock.advance(Duration.ofMinutes(16))
        assertFalse(guard.isLocked("1.2.3.4", "acme"))
    }

    @Test fun `many addresses guessing one login lock that login`() {
        val clock = FakeClock()
        val guard = BindGuard(maxFailures = 5, window = Duration.ofMinutes(15), clock = clock)
        repeat(10) { guard.recordFailure("9.9.9.$it", "acme") }
        assertTrue(guard.isLocked("8.8.8.8", "acme"))
        assertFalse(guard.isLocked("8.8.8.8", "other"))
    }

    @Test fun `failures from addresses the login doesn't allow never lock the login (S-017)`() {
        val guard = BindGuard(maxFailures = 5, window = Duration.ofMinutes(15), clock = FakeClock())
        repeat(30) { guard.recordFailure("9.9.9.$it", "acme", countForLogin = false) }
        assertFalse(guard.isLocked("102.89.3.7", "acme"))
    }

    @Test fun `a success clears the address's failures`() {
        val guard = BindGuard(maxFailures = 3, window = Duration.ofMinutes(15), clock = FakeClock())
        repeat(2) { guard.recordFailure("1.2.3.4", "acme") }
        guard.recordSuccess("1.2.3.4", "acme")
        repeat(2) { guard.recordFailure("1.2.3.4", "acme") }
        assertFalse(guard.isLocked("1.2.3.4", "acme"))
    }

    @Test fun `open connections per login are capped`() {
        val binds = BindRegistry()
        assertTrue(binds.tryOpen("acct-1", max = 2))
        assertTrue(binds.tryOpen("acct-1", max = 2))
        assertFalse(binds.tryOpen("acct-1", max = 2))
        binds.close("acct-1")
        assertTrue(binds.tryOpen("acct-1", max = 2))
        assertEquals(2, binds.open("acct-1"))
    }
}
