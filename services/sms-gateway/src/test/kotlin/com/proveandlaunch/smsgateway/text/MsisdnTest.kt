// Tests for cleaning up destination numbers and finding their country and (for Nigeria) their network.
package com.proveandlaunch.smsgateway.text

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class MsisdnTest {
    @Test fun `Nigerian numbers in every common shape become 234 numbers`() {
        assertEquals(2348031234567, Msisdn.normalise("08031234567", defaultCountry = "234"))
        assertEquals(2348031234567, Msisdn.normalise("+234 803 123 4567", defaultCountry = "234"))
        assertEquals(2348031234567, Msisdn.normalise("002348031234567", defaultCountry = "234"))
        assertEquals(2348031234567, Msisdn.normalise("2348031234567", defaultCountry = "234"))
        assertEquals(2348031234567, Msisdn.normalise("234-0803-123-4567", defaultCountry = "234"))
    }

    @Test fun `junk is refused`() {
        assertNull(Msisdn.normalise("", "234"))
        assertNull(Msisdn.normalise("0803ABC4567", "234"))
        assertNull(Msisdn.normalise("1234", "234"))
        assertNull(Msisdn.normalise("1".repeat(16), "234"))
    }

    @Test fun `country comes from the longest matching calling code`() {
        assertEquals("NG", Countries.of(2348031234567)?.iso)
        assertEquals("GH", Countries.of(233241234567)?.iso)
        assertEquals("US", Countries.of(14155550100)?.iso)
        assertEquals("GB", Countries.of(447700900123)?.iso)
        assertNull(Countries.of(9991234567))
    }

    @Test fun `Nigerian prefixes give the network`() {
        assertEquals(Network.MTN, NigeriaNetworks.of(2348031234567))
        assertEquals(Network.AIRTEL, NigeriaNetworks.of(2348021234567))
        assertEquals(Network.GLO, NigeriaNetworks.of(2348051234567))
        assertEquals(Network.NINE_MOBILE, NigeriaNetworks.of(2348091234567))
        assertEquals(Network.MTN, NigeriaNetworks.of(2347025123456))
        assertEquals(Network.OTHER, NigeriaNetworks.of(2347021234567))
        // A Nigerian number must be 13 digits long.
        assertNull(Msisdn.normalise("080312345", "234"))
    }
}
