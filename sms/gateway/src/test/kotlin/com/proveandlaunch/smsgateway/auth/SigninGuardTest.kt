package com.proveandlaunch.smsgateway.auth

import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.time.ZoneOffset
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** The HTTP sign-in lockout can't be turned against a real client, and never confirms a username (finding S-339). */
class SigninGuardTest {
    private var now = Instant.parse("2026-12-21T10:00:00Z")
    private val clock = object : Clock() {
        override fun getZone() = ZoneOffset.UTC
        override fun withZone(zone: java.time.ZoneId?) = this
        override fun instant() = now
    }
    private val guard = SigninGuard(maxFailures = 5, window = Duration.ofMinutes(15), clock = clock)

    @Test fun `strangers guessing from many addresses don't lock out an address that signed in lately`() {
        guard.recordSuccess("198.51.100.7", "ada.obi")
        for (i in 1..40) guard.recordFailure("203.0.113.$i", "ada.obi")
        assertFalse(guard.isLocked("198.51.100.7", "ada.obi"))
        // A new address for the same username is held back while the guessing goes on, so a botnet can't brute-force it.
        assertTrue(guard.isLocked("192.0.2.1", "ada.obi"))
        now = now.plus(Duration.ofMinutes(16))
        assertFalse(guard.isLocked("192.0.2.1", "ada.obi"))
    }

    @Test fun `a username that doesn't exist locks exactly like one that does`() {
        for (i in 1..10) { guard.recordFailure("203.0.113.$i", "ada.obi"); guard.recordFailure("203.0.113.$i", "nobody99") }
        assertTrue(guard.isLocked("192.0.2.1", "ada.obi"))
        assertTrue(guard.isLocked("192.0.2.1", "nobody99"))
    }

    @Test fun `a right password for one username doesn't wash away an address's failures for others`() {
        repeat(4) { guard.recordFailure("203.0.113.9", "victim1") }
        guard.recordSuccess("203.0.113.9", "attacker")
        guard.recordFailure("203.0.113.9", "victim2")
        assertTrue(guard.isLocked("203.0.113.9", "anyone"))
    }

    @Test fun `repeated failures from one address lock it, and a trusted address's own typos still count for it`() {
        guard.recordSuccess("198.51.100.7", "ada.obi")
        repeat(5) { guard.recordFailure("198.51.100.7", "ada.obi") }
        assertTrue(guard.isLocked("198.51.100.7", "ada.obi"))
        // ...but they don't count towards locking the username for everyone else.
        assertFalse(guard.isLocked("192.0.2.1", "ada.obi"))
    }
}
