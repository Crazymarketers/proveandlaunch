// Which addresses the gateway may connect out to (findings S-044, S-045). Literal addresses only, so no DNS is needed.
package com.proveandlaunch.smsgateway.partners

import java.net.InetAddress
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class PartnerAddressTest {
    private fun kind(a: String) = PartnerAddress.kind(InetAddress.getByName(a))

    @Test fun `public, private and local addresses are told apart, including the forms Java's own checks miss`() {
        assertEquals(AddressKind.PUBLIC, kind("8.8.8.8"))
        assertEquals(AddressKind.PUBLIC, kind("2606:4700::1111"))
        for (a in listOf("10.1.2.3", "172.20.0.1", "192.168.1.1", "fd00:ec2::254")) assertEquals(AddressKind.PRIVATE, kind(a), a)
        for (a in listOf("127.0.0.1", "0.0.0.0", "169.254.169.254", "100.64.0.1", "198.18.0.1", "240.0.0.1", "255.255.255.255",
            "224.0.0.1", "192.0.2.1", "::1", "::", "fe80::1", "ff02::1", "64:ff9b::a9fe:a9fe", "2002:a9fe:a9fe::1", "2001:0:4136:e378::1",
            "2001:db8::1", "::ffff:127.0.0.1")) assertEquals(AddressKind.LOCAL, kind(a), a)
    }

    @Test fun `private addresses only for private-line partners, local ones only in development`() {
        assertFalse(PartnerAddress.allowed(AddressKind.PRIVATE, allowLocal = false, privateLink = false))
        assertTrue(PartnerAddress.allowed(AddressKind.PRIVATE, allowLocal = false, privateLink = true))
        assertFalse(PartnerAddress.allowed(AddressKind.LOCAL, allowLocal = false, privateLink = true))
        assertTrue(PartnerAddress.allowed(AddressKind.LOCAL, allowLocal = true, privateLink = false))
        assertFailsWith<java.net.ConnectException> { PartnerAddress.resolve("169.254.169.254", allowLocal = false, privateLink = true) }
    }
}
