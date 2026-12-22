// An SMPP login a business uses to send through us, and where logins are looked up.
package com.proveandlaunch.smsgateway

import com.proveandlaunch.smsgateway.auth.IpAllowList

/**
 * One person's SMS sign-in (system_id = their SMS username, migration 0106), used for SMPP binds and the HTTP API.
 *
 * SMPP 3.4 passwords are at most 8 characters, which is weak on its own, so every login also carries a required IP
 * allow-list, and TLS is offered. Limits live on the login so one noisy client cannot starve the others.
 */
data class SmppAccount(
    /** Our id for the login (a database uuid in production). */
    val id: String,
    /** The business that owns the login; every charge and report is booked to it. */
    val tenantId: String,
    /** What the client sends as system_id (at most 16 characters in SMPP 3.4). */
    val systemId: String,
    /** Argon2id PHC string, the same format the app writes (modules/identity/passwords.ts). */
    val passwordHash: String,
    /** Addresses allowed to bind. Empty means nobody, never everybody. */
    val allowedIps: IpAllowList,
    /** Open connections allowed at once for this login. */
    val maxBinds: Int,
    /** Messages per second across all of this login's connections. */
    val tps: Double,
    /** Short burst allowed above the rate. */
    val burst: Int,
    /**
     * Sender IDs registered for this business. Kept for reference only: since 0124 any well-formed name may be used
     * ([com.proveandlaunch.smsgateway.policy.SenderName]); other brands' names are refused by the database.
     */
    val senders: Set<String>,
    /** ISO country codes this login may send to; null means wherever we have a price. */
    val countries: Set<String>?,
    /** Message classes this login may use (see [MessageClass]). */
    val classes: Set<MessageClass>,
    /** Class used when the client leaves service_type blank. */
    val defaultClass: MessageClass,
    /** The business's billing currency; prices are looked up in this currency (the gateway is multi-currency). */
    val currency: String,
    /** Messages waiting to be sent before new ones are refused with ESME_RMSGQFUL. */
    val maxQueued: Int,
    /** Switched-off logins cannot bind; they get the same answer as a wrong password. */
    val active: Boolean,
    /** How messages came in: "smpp" or "http". Over HTTP [id] is the sign-in's id, or an old API key's. */
    val door: String = "smpp",
    /** A test API key: every check runs, nothing is saved, charged or sent. */
    val test: Boolean = false,
    /** Whether the super admin left SMPP open for the business (Console → Features, migration 0098). */
    val smppOn: Boolean = true,
    /** Whether the super admin left the HTTP API open for the business. */
    val apiOn: Boolean = true,
    /**
     * The owner chose to let the HTTP API take this sign-in from any address (an audited choice, finding S-340).
     * Otherwise HTTP, like SMPP, accepts only [allowedIps], and an empty list allows nobody. SMPP ignores this.
     */
    val anyAddress: Boolean = false,
) {
    /** Never print the hash, even in a debugger or a stack trace. */
    override fun toString() = "SmppAccount(id=$id, systemId=$systemId, tenantId=$tenantId, active=$active)"
}

/** Where logins come from. In memory for development and tests; Postgres (with row-level security) comes next. */
interface AccountStore {
    /** The login with this system_id, or null. Matching is exact, so "Acme01" and "acme01" are different logins. */
    fun findBySystemId(systemId: String): SmppAccount?

    /**
     * Whether any login allows this address. Connections from anywhere else are closed before any SMPP or password
     * work, which keeps floods from strangers off the server without telling them anything about a login (S-018).
     */
    fun anyLoginAllows(address: java.net.InetAddress): Boolean
}

/** A fixed list of logins, for tests and the development mode in Main. */
class InMemoryAccountStore(accounts: List<SmppAccount>) : AccountStore {
    private val bySystemId = accounts.associateBy { it.systemId }
    override fun findBySystemId(systemId: String) = bySystemId[systemId]
    override fun anyLoginAllows(address: java.net.InetAddress) = bySystemId.values.any { it.allowedIps.allows(address) }
}
