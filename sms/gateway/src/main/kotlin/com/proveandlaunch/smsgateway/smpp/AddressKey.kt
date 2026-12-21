// Groups client addresses for limits. One IPv6 customer gets a whole /64, so counting each IPv6 address on its own
// would let one source make unlimited "new" addresses (finding S-018).
package com.proveandlaunch.smsgateway.smpp

import java.net.Inet6Address
import java.net.InetAddress

/** The key per-address limits and lockouts count by: the full IPv4 address, or the IPv6 /64 prefix. */
fun addressKey(address: InetAddress): String {
    if (address !is Inet6Address) return address.hostAddress
    val b = address.address
    return (0 until 8 step 2).joinToString(":", postfix = "::/64") { "%x".format(((b[it].toInt() and 0xFF) shl 8) or (b[it + 1].toInt() and 0xFF)) }
}
