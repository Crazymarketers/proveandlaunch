// Which addresses the gateway may connect out to (findings S-044, S-045). A partner's host is typed by a person, so a
// mistake or a hostile edit must not point the gateway at our own network, a cloud metadata service or someone
// else's internal machines. The check runs at every connect, on the address actually connected to, so a name that
// later resolves somewhere else (DNS rebinding) is caught too.
package com.proveandlaunch.smsgateway.partners

import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress

/** Where an address sits, for deciding whether a partner may use it. */
enum class AddressKind {
    /** The internet. */
    PUBLIC,
    /** RFC 1918 and IPv6 unique-local: allowed only for a partner marked as reached over a private line. */
    PRIVATE,
    /** Loopback, link-local (cloud metadata), carrier NAT, documentation, multicast, reserved and tunnelled forms. */
    LOCAL,
}

object PartnerAddress {
    /** Sorts [a] into public, private or local. Tunnelled IPv6 forms that embed an IPv4 address count as local. */
    fun kind(a: InetAddress): AddressKind = when (a) {
        is Inet4Address -> v4(a.address)
        is Inet6Address -> v6(a.address)
        else -> AddressKind.LOCAL
    }

    /**
     * Resolves [host] and returns the first address the partner may use, or throws. [allowLocal] is for local
     * development and tests only (fake partners on 127.0.0.1); [privateLink] lets a private-line partner use RFC 1918
     * and unique-local addresses, never loopback, link-local or metadata addresses.
     */
    fun resolve(host: String, allowLocal: Boolean, privateLink: Boolean): InetAddress {
        val all = InetAddress.getAllByName(host)
        return all.firstOrNull { allowed(kind(it), allowLocal, privateLink) }
            ?: throw java.net.ConnectException("partner address not allowed")
    }

    /** Whether an address of [k] may be used. */
    fun allowed(k: AddressKind, allowLocal: Boolean, privateLink: Boolean): Boolean = when (k) {
        AddressKind.PUBLIC -> true
        AddressKind.PRIVATE -> privateLink || allowLocal
        AddressKind.LOCAL -> allowLocal
    }

    private fun v4(b: ByteArray): AddressKind {
        val a = b[0].toInt() and 0xFF
        val c = b[1].toInt() and 0xFF
        val d = b[2].toInt() and 0xFF
        return when {
            a == 10 || (a == 172 && c in 16..31) || (a == 192 && c == 168) -> AddressKind.PRIVATE
            a == 0 || a == 127 || a >= 224 -> AddressKind.LOCAL                       // this network, loopback, multicast, reserved
            a == 169 && c == 254 -> AddressKind.LOCAL                                 // link-local, cloud metadata
            a == 100 && c in 64..127 -> AddressKind.LOCAL                             // carrier-grade NAT
            a == 198 && c in 18..19 -> AddressKind.LOCAL                              // benchmarking
            a == 192 && c == 0 && d in setOf(0, 2) -> AddressKind.LOCAL               // IETF, documentation
            (a == 198 && c == 51 && d == 100) || (a == 203 && c == 0 && d == 113) -> AddressKind.LOCAL // documentation
            a == 192 && c == 88 && d == 99 -> AddressKind.LOCAL                       // 6to4 relay
            else -> AddressKind.PUBLIC
        }
    }

    private fun v6(b: ByteArray): AddressKind {
        val w0 = ((b[0].toInt() and 0xFF) shl 8) or (b[1].toInt() and 0xFF)
        val w1 = ((b[2].toInt() and 0xFF) shl 8) or (b[3].toInt() and 0xFF)
        val first10 = b.copyOfRange(0, 10).all { it.toInt() == 0 }
        return when {
            // ::, ::1, IPv4-compatible and IPv4-mapped (::ffff:a.b.c.d): judged by their IPv4 part only if public.
            first10 && ((b[10].toInt() and 0xFF) == 0xFF && (b[11].toInt() and 0xFF) == 0xFF) -> v4(b.copyOfRange(12, 16)).let { if (it == AddressKind.PUBLIC) it else AddressKind.LOCAL }
            first10 -> AddressKind.LOCAL
            (w0 and 0xFE00) == 0xFC00 -> AddressKind.PRIVATE                         // fc00::/7 unique local
            (w0 and 0xFFC0) == 0xFE80 || (w0 and 0xFFC0) == 0xFEC0 -> AddressKind.LOCAL // link-local, old site-local
            (w0 and 0xFF00) == 0xFF00 -> AddressKind.LOCAL                            // multicast
            w0 == 0x0064 && w1 == 0xFF9B -> AddressKind.LOCAL                         // NAT64 64:ff9b::/96 (and /48)
            w0 == 0x2002 -> AddressKind.LOCAL                                         // 6to4 embeds an IPv4 address
            w0 == 0x2001 && w1 == 0x0000 -> AddressKind.LOCAL                         // Teredo
            w0 == 0x2001 && w1 == 0x0DB8 -> AddressKind.LOCAL                         // documentation
            w0 == 0x0100 && w1 == 0 -> AddressKind.LOCAL                              // discard-only
            else -> AddressKind.PUBLIC
        }
    }
}
