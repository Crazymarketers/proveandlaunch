// The addresses an SMPP login may bind from. Required for every login because SMPP passwords are short.
package com.proveandlaunch.smsgateway.auth

import java.net.InetAddress

/** A list of IPv4/IPv6 addresses and CIDR ranges. Matching is exact bit-prefix comparison; no DNS is ever used. */
class IpAllowList private constructor(private val ranges: List<Range>) {
    private class Range(val network: ByteArray, val prefix: Int)

    /** True when [address] is inside one of the ranges. An empty list allows nobody. */
    fun allows(address: InetAddress): Boolean {
        val a = address.address
        return ranges.any { r -> r.network.size == a.size && prefixMatches(r.network, a, r.prefix) }
    }

    val size: Int get() = ranges.size

    companion object {
        private val IPV4 = Regex("""^\d{1,3}(\.\d{1,3}){3}$""")
        private val IPV6 = Regex("""^[0-9A-Fa-f:]+$""")

        /**
         * Parses entries such as `41.58.0.0/16`, `102.89.3.7` or `2c0f:f5c0::/32`. A bad entry throws, because
         * silently skipping it would leave the customer unable to bind with no clue why. Ranges wider than /8
         * (IPv4) or /16 (IPv6) are refused: they make the list pointless.
         */
        fun parse(entries: List<String>): IpAllowList = IpAllowList(entries.map { parseOne(it.trim()) })

        private fun parseOne(entry: String): Range {
            val (host, bits) = entry.split('/').let { if (it.size == 2) it[0] to it[1] else if (it.size == 1) it[0] to null else bad(entry) }
            // Only literal addresses: InetAddress.getByName on a name would do a DNS lookup.
            if (!(host.matches(IPV4) || (host.contains(':') && host.matches(IPV6)))) bad(entry)
            val addr = try { InetAddress.getByName(host).address } catch (e: Exception) { bad(entry) }
            val max = addr.size * 8
            val prefix = bits?.toIntOrNull() ?: if (bits == null) max else bad(entry)
            val min = if (addr.size == 4) 8 else 16
            if (prefix !in min..max) bad(entry)
            return Range(addr, prefix)
        }

        private fun bad(entry: String): Nothing = throw IllegalArgumentException("Not an IP address or range we accept: $entry")

        private fun prefixMatches(net: ByteArray, addr: ByteArray, prefix: Int): Boolean {
            var bitsLeft = prefix
            for (i in net.indices) {
                if (bitsLeft <= 0) return true
                val mask = if (bitsLeft >= 8) 0xFF else (0xFF shl (8 - bitsLeft)) and 0xFF
                if ((net[i].toInt() and mask) != (addr[i].toInt() and mask)) return false
                bitsLeft -= 8
            }
            return true
        }
    }
}
