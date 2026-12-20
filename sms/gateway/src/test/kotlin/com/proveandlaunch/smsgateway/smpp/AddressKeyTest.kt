// Tests for how client addresses are grouped for limits: IPv4 by address, IPv6 by /64 (finding S-018).
package com.proveandlaunch.smsgateway.smpp

import java.net.InetAddress
import kotlin.test.Test
import kotlin.test.assertEquals

class AddressKeyTest {
    @Test fun `IPv4 counts per address, IPv6 per 64-bit prefix`() {
        assertEquals("41.58.1.2", addressKey(InetAddress.getByName("41.58.1.2")))
        val a = addressKey(InetAddress.getByName("2c0f:f5c0:1:2:aaaa::1"))
        val b = addressKey(InetAddress.getByName("2c0f:f5c0:1:2:bbbb::9"))
        assertEquals(a, b)
        assertEquals("2c0f:f5c0:1:2::/64", a)
    }
}
