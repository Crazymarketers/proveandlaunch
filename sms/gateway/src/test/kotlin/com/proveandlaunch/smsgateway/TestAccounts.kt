// Ready-made SMPP logins for tests, so each test states only what it changes.
package com.proveandlaunch.smsgateway

import com.proveandlaunch.smsgateway.auth.IpAllowList
import com.proveandlaunch.smsgateway.auth.PasswordHasher

object TestAccounts {
    /** Hashing is deliberately slow (Argon2id), so tests share one hash. */
    val PASSWORD = "Xk3pQ9ab"
    val HASH: String by lazy { PasswordHasher.hash(PASSWORD) }

    fun acme(
        systemId: String = "acme01",
        ips: List<String> = listOf("127.0.0.1/32", "::1/128"),
        maxBinds: Int = 4,
        tps: Double = 100.0,
        maxQueued: Int = 10_000,
        countries: Set<String> = setOf("NG"),
        classes: Set<MessageClass> = setOf(MessageClass.MARKETING, MessageClass.TRANSACTIONAL),
        active: Boolean = true,
    ) = SmppAccount(
        id = "acct-$systemId", tenantId = "tenant-1", systemId = systemId, passwordHash = HASH,
        allowedIps = IpAllowList.parse(ips), maxBinds = maxBinds, tps = tps, burst = tps.toInt().coerceAtLeast(1),
        senders = setOf("ACME", "AcmeAlerts"), countries = countries, classes = classes,
        defaultClass = MessageClass.MARKETING, currency = "NGN", maxQueued = maxQueued, active = active,
    )
}
