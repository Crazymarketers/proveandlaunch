// Tests for the per-login IP allow-list. An SMPP password is at most 8 characters, so the allow-list is a
// required second factor: an empty list lets nobody in.
package com.proveandlaunch.smsgateway.auth

import java.net.InetAddress
import kotlin.test.Test
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class IpAllowListTest {
    private fun ip(s: String) = InetAddress.getByName(s)

    @Test fun `IPv4 ranges and single addresses match`() {
        val list = IpAllowList.parse(listOf("41.58.0.0/16", "102.89.3.7"))
        assertTrue(list.allows(ip("41.58.200.1")))
        assertTrue(list.allows(ip("102.89.3.7")))
        assertFalse(list.allows(ip("102.89.3.8")))
        assertFalse(list.allows(ip("41.59.0.1")))
    }

    @Test fun `IPv6 ranges match and never match IPv4`() {
        val list = IpAllowList.parse(listOf("2c0f:f5c0::/32"))
        assertTrue(list.allows(ip("2c0f:f5c0:1::9")))
        assertFalse(list.allows(ip("2c0f:f5c1::1")))
        assertFalse(list.allows(ip("41.58.0.1")))
    }

    @Test fun `an empty list allows nobody`() {
        assertFalse(IpAllowList.parse(emptyList()).allows(ip("127.0.0.1")))
    }

    @Test fun `bad entries are refused rather than ignored`() {
        assertFailsWith<IllegalArgumentException> { IpAllowList.parse(listOf("41.58.0.0/33")) }
        assertFailsWith<IllegalArgumentException> { IpAllowList.parse(listOf("example.com")) }
        // A whole-internet range defeats the point of the list.
        assertFailsWith<IllegalArgumentException> { IpAllowList.parse(listOf("0.0.0.0/0")) }
    }
}
