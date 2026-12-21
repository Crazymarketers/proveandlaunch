// The SMPP server customers connect to: accepts connections, checks binds, and turns submit_sm into accepted
// messages. Built on jSMPP for the protocol; every decision (who may bind, what is accepted) is made here.
package com.proveandlaunch.smsgateway.smpp

import com.proveandlaunch.smsgateway.AccountStore
import com.proveandlaunch.smsgateway.GatewayConfig
import com.proveandlaunch.smsgateway.SmppAccount
import com.proveandlaunch.smsgateway.SmppStatus
import com.proveandlaunch.smsgateway.accept.AcceptPipeline
import com.proveandlaunch.smsgateway.accept.AcceptResult
import com.proveandlaunch.smsgateway.accept.SubmitRequest
import com.proveandlaunch.smsgateway.auth.BindGuard
import com.proveandlaunch.smsgateway.auth.BindRegistry
import com.proveandlaunch.smsgateway.auth.PasswordHasher
import com.proveandlaunch.smsgateway.ops.AuditSink
import com.proveandlaunch.smsgateway.policy.TokenBucket
import com.proveandlaunch.smsgateway.text.SmsText
import com.proveandlaunch.smsgateway.text.InvalidPartException
import com.proveandlaunch.smsgateway.text.UnsupportedCodingException
import java.security.SecureRandom
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import org.jsmpp.bean.BindType
import org.jsmpp.bean.BroadcastSm
import org.jsmpp.bean.CancelBroadcastSm
import org.jsmpp.bean.CancelSm
import org.jsmpp.bean.DataSm
import org.jsmpp.bean.InterfaceVersion
import org.jsmpp.bean.OptionalParameter
import org.jsmpp.bean.QueryBroadcastSm
import org.jsmpp.bean.QuerySm
import org.jsmpp.bean.ReplaceSm
import org.jsmpp.bean.SubmitMulti
import org.jsmpp.bean.SubmitSm
import org.jsmpp.extra.ProcessRequestException
import org.jsmpp.extra.SessionState
import org.jsmpp.session.BroadcastSmResult
import org.jsmpp.session.DataSmResult
import org.jsmpp.session.QueryBroadcastSmResult
import org.jsmpp.session.QuerySmResult
import org.jsmpp.session.SMPPServerSession
import org.jsmpp.DefaultPDUSender
import org.jsmpp.SynchronizedPDUSender
import org.jsmpp.session.connection.Connection
import org.jsmpp.session.connection.ServerConnection
import org.jsmpp.session.ServerMessageReceiverListener
import org.jsmpp.session.Session
import org.jsmpp.session.SubmitMultiResult
import org.jsmpp.session.SubmitSmResult
import org.jsmpp.util.MessageId
import java.time.Clock
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/** Listens for SMPP connections and handles binds and submits. */
class SmppFrontDoor(
    private val config: GatewayConfig,
    private val sockets: GatewayServerSockets,
    private val accounts: AccountStore,
    private val pipeline: AcceptPipeline,
    private val reports: ReportDispatcher,
    private val binds: BindRegistry,
    private val guard: BindGuard,
    private val audit: AuditSink,
    private val clock: Clock,
    private val workers: ExecutorService,
) : AutoCloseable {
    /** A connection that passed the bind checks. */
    private class Bound(val account: SmppAccount, val type: BindType, val ip: String)

    private val bound = ConcurrentHashMap<String, Bound>()
    private val sessions = ConcurrentHashMap.newKeySet<SMPPServerSession>()
    private val buckets = ConcurrentHashMap<String, TokenBucket>()
    private val connections = AtomicInteger()
    private val perIp = ConcurrentHashMap<String, AtomicInteger>()
    private val stopped = AtomicBoolean(false)
    private lateinit var serverConn: ServerConnection
    private val receiver = Receiver()
    private val closer = Executors.newSingleThreadScheduledExecutor(Thread.ofPlatform().daemon(true).name("smsgw-closer").factory())

    /** Random per process: lets the log tell repeated unknown system_ids apart without storing what was typed. */
    private val fingerprintKey = ByteArray(32).also { SecureRandom().nextBytes(it) }

    val port: Int get() = sockets.socket?.localPort ?: -1

    /**
     * Our own accept loop instead of jSMPP's listener, so that (1) strangers are turned away before any SMPP work and
     * (2) every session reads PDUs through [BoundedPduReader] (finding S-015).
     */
    fun start() {
        serverConn = sockets.listen(config.port, 0)
        Thread.ofPlatform().daemon(true).name("smsgw-accept").start {
            while (!stopped.get()) {
                val conn = try { serverConn.accept() } catch (e: Exception) {
                    if (stopped.get()) return@start
                    audit.record("accept.failed", mapOf("error" to e.javaClass.simpleName))
                    continue
                }
                workers.execute { admit(conn) }
            }
        }
    }

    override fun close() {
        if (!stopped.compareAndSet(false, true)) return
        runCatching { serverConn.close() }
        closer.shutdownNow()
        sessions.forEach { runCatching { it.unbindAndClose() } }
    }

    /** Connection-level checks, then the SMPP session. */
    private fun admit(conn: Connection) {
        val address = conn.inetAddress
        // Only addresses some login allows get any further: a stranger can't use our CPU or connection slots, and
        // learns nothing about any login because the socket simply closes (finding S-018).
        // If the check itself fails (database down) the socket is closed too, so clients reconnecting in a loop can't
        // pile up open connections (finding S-041).
        val allowed = try { accounts.anyLoginAllows(address) } catch (e: Exception) {
            audit.record("connection.refused", mapOf("reason" to "check_failed", "error" to e.javaClass.simpleName))
            conn.close()
            return
        }
        if (!allowed) {
            audit.record("connection.refused", mapOf("reason" to "address_unknown", "ip" to addressKey(address)))
            conn.close()
            return
        }
        // Cap total connections so a flood of half-open sockets can't use up the server.
        if (connections.incrementAndGet() > config.maxConnections) {
            connections.decrementAndGet()
            audit.record("connection.refused", mapOf("reason" to "server_full"))
            conn.close()
            return
        }
        // And per address (IPv6 per /64), so one source can't take every slot with idle sockets.
        val ipKey = addressKey(address)
        val onIp = perIp.compute(ipKey) { _, c -> (c ?: AtomicInteger()).apply { incrementAndGet() } }!!.get()
        if (onIp > config.maxConnectionsPerIp) {
            perIp.computeIfPresent(ipKey) { _, c -> if (c.decrementAndGet() <= 0) null else c }
            connections.decrementAndGet()
            audit.record("connection.refused", mapOf("reason" to "address_full", "ip" to ipKey))
            conn.close()
            return
        }
        val s = try {
            conn.setSoTimeout(config.bindTimeoutMs.toInt())
            lateinit var session: SMPPServerSession
            session = SMPPServerSession(
                conn, null, receiver, null, PDU_WORKERS, PDU_QUEUE,
                SynchronizedPDUSender(DefaultPDUSender()), BoundedPduReader { session.sessionState.isBound },
            )
            session
        } catch (e: Exception) {
            perIp.computeIfPresent(ipKey) { _, c -> if (c.decrementAndGet() <= 0) null else c }
            connections.decrementAndGet()
            conn.close()
            return
        }
        handle(s, ipKey)
    }

    private fun handle(s: SMPPServerSession, ipKey: String) {
        sessions += s
        val released = AtomicBoolean(false)
        fun release() {
            if (!released.compareAndSet(false, true)) return
            sessions -= s
            connections.decrementAndGet()
            perIp.computeIfPresent(ipKey) { _, c -> if (c.decrementAndGet() <= 0) null else c }
            bound.remove(s.sessionId)?.let { b ->
                binds.close(b.account.id)
                reports.removeReceiver(b.account.id, s)
                audit.record("unbind", mapOf("account" to b.account.id, "ip" to b.ip))
            }
        }
        s.addSessionStateListener { newState, _, _ -> if (newState == SessionState.CLOSED) release() }
        try {
            bind(s, ipKey)
        } catch (e: Exception) {
            // Timeouts, TLS handshake failures and dropped sockets before a bind end up here.
            audit.record("connection.closed", mapOf("reason" to e.javaClass.simpleName, "detail" to e.message?.take(120)))
            runCatching { s.close() }
            release()
        }
        if (s.sessionState == SessionState.CLOSED) release()
    }

    private fun bind(s: SMPPServerSession, ip: String) {
        val req = s.waitForBind(config.bindTimeoutMs)
        // SMPP 3.4 caps system_id at 16 characters; longer is refused, never cut down to match a real login.
        val systemId = req.systemId.orEmpty().let { if (it.length > 16) "" else it }
        val password = req.password.orEmpty()

        val account = accounts.findBySystemId(systemId)
        fun refuse(reason: String, status: Int, countsAsFailure: Boolean) {
            // Count against the login only from an address the login allows, or strangers could lock it (S-017).
            if (countsAsFailure) guard.recordFailure(ip, systemId, countForLogin = account?.allowedIps?.allows(s.inetAddress) == true)
            // Name the login only when it exists: what someone typed as a system_id may be a password (S-022).
            val who = account?.let { "account" to it.id } ?: ("system_id_fp" to fingerprint(systemId))
            audit.record("bind.refused", mapOf(who, "ip" to ip, "reason" to reason))
            runCatching { req.reject(status) }
            // Close a moment later, not at once: clients handle the bind response on another thread from the one
            // that notices the socket closing, and an instant close can make them lose the answer and hang until
            // their own timeout. Most clients close first anyway.
            closer.schedule({ runCatching { s.close() } }, 1, TimeUnit.SECONDS)
        }

        // No password work for a locked address: a locked guesser already knows it failed, and skipping the
        // Argon2 check keeps a guessing flood from costing us CPU.
        if (guard.isLocked(ip, systemId)) return refuse("locked", SmppStatus.ESME_RINVPASWD, countsAsFailure = false)
        // The password is always checked (or a dummy for unknown logins) before anything else, and every failure
        // gets the same status, so a caller can't learn which logins exist or which addresses are allowed.
        val passwordOk = if (account == null) PasswordHasher.verifyDummy(password) else PasswordHasher.verify(account.passwordHash, password)
        val reason = when {
            account == null -> "unknown_login"
            !passwordOk -> "wrong_password"
            !account.allowedIps.allows(s.inetAddress) -> "ip_not_allowed"
            !account.active -> "inactive"
            !account.smppOn -> "smpp_off"
            else -> null
        }
        if (reason != null || account == null) return refuse(reason ?: "unknown_login", SmppStatus.ESME_RINVPASWD, countsAsFailure = true)

        if (!binds.tryOpen(account.id, account.maxBinds)) return refuse("too_many_binds", SmppStatus.ESME_RBINDFAIL, countsAsFailure = false)
        bound[s.sessionId] = Bound(account, req.bindType, ip)
        try {
            req.accept(config.serverSystemId, InterfaceVersion.IF_34)
        } catch (e: Exception) {
            bound.remove(s.sessionId)
            binds.close(account.id)
            throw e
        }
        guard.recordSuccess(ip, systemId)
        s.enquireLinkTimer = config.enquireLinkMs
        if (req.bindType == BindType.BIND_RX || req.bindType == BindType.BIND_TRX) reports.addReceiver(account.id, s)
        audit.record("bind.ok", mapOf("account" to account.id, "system_id" to systemId, "ip" to ip, "type" to req.bindType.name))
    }

    private fun fingerprint(value: String): String {
        val mac = Mac.getInstance("HmacSHA256").apply { init(SecretKeySpec(fingerprintKey, "HmacSHA256")) }
        return mac.doFinal(value.toByteArray()).take(6).joinToString("") { "%02x".format(it) }
    }

    private companion object {
        /** jSMPP's defaults: PDU-processing threads per session and their queue. */
        const val PDU_WORKERS = 3
        const val PDU_QUEUE = 100
    }

    /** Handles PDUs from bound sessions. Only submit_sm is supported in this step; the rest are refused cleanly. */
    private inner class Receiver : ServerMessageReceiverListener {
        override fun onAcceptSubmitSm(submitSm: SubmitSm, source: SMPPServerSession): SubmitSmResult {
            val b = bound[source.sessionId] ?: throw ProcessRequestException("not bound", SmppStatus.ESME_RINVBNDSTS)
            if (b.type == BindType.BIND_RX) throw ProcessRequestException("receiver connections cannot send", SmppStatus.ESME_RINVBNDSTS)
            val bucket = buckets.computeIfAbsent(b.account.id) { TokenBucket(b.account.tps, b.account.burst, clock) }
            if (!bucket.tryTake()) throw ProcessRequestException("throttled", SmppStatus.ESME_RTHROTTLED)

            val payload = (submitSm.getOptionalParameter(OptionalParameter.Tag.MESSAGE_PAYLOAD) as? OptionalParameter.OctetString)?.value
            val short = submitSm.shortMessage ?: ByteArray(0)
            // SMPP 3.4: text goes in short_message or message_payload, never both.
            if (short.isNotEmpty() && payload != null && payload.isNotEmpty()) throw ProcessRequestException("both short_message and message_payload", SmppStatus.ESME_RSUBMITFAIL)
            val bytes = if (short.isNotEmpty()) short else payload ?: ByteArray(0)
            val message = try {
                SmsText.read(bytes, submitSm.dataCoding.toInt(), submitSm.isUdhi)
            } catch (e: UnsupportedCodingException) {
                throw ProcessRequestException(e.message, SmppStatus.ESME_RSUBMITFAIL)
            } catch (e: InvalidPartException) {
                throw ProcessRequestException(e.message, SmppStatus.ESME_RINVMSGLEN)
            }
            // registered_delivery bits 0-1: 01 = report on success or failure, 10 = on failure only. Both mean "send one".
            val wantsReceipt = (submitSm.registeredDelivery.toInt() and 0x03) != 0
            val result = pipeline.accept(b.account, SubmitRequest(submitSm.sourceAddr.orEmpty(), submitSm.destAddress.orEmpty(), submitSm.serviceType.orEmpty(), message, wantsReceipt))
            return when (result) {
                is AcceptResult.Accepted -> SubmitSmResult(MessageId(result.messageId), emptyArray())
                is AcceptResult.Rejected -> throw ProcessRequestException(result.reason, result.status)
            }
        }

        private fun unsupported(): Nothing = throw ProcessRequestException("not supported", SmppStatus.ESME_RINVCMDID)
        override fun onAcceptSubmitMulti(submitMulti: SubmitMulti, source: SMPPServerSession): SubmitMultiResult = unsupported()
        override fun onAcceptQuerySm(querySm: QuerySm, source: SMPPServerSession): QuerySmResult = unsupported()
        override fun onAcceptReplaceSm(replaceSm: ReplaceSm, source: SMPPServerSession) = unsupported()
        override fun onAcceptCancelSm(cancelSm: CancelSm, source: SMPPServerSession) = unsupported()
        override fun onAcceptBroadcastSm(broadcastSm: BroadcastSm, source: SMPPServerSession): BroadcastSmResult = unsupported()
        override fun onAcceptCancelBroadcastSm(cancelBroadcastSm: CancelBroadcastSm, source: SMPPServerSession) = unsupported()
        override fun onAcceptQueryBroadcastSm(queryBroadcastSm: QueryBroadcastSm, source: SMPPServerSession): QueryBroadcastSmResult = unsupported()
        override fun onAcceptDataSm(dataSm: DataSm, source: Session): DataSmResult = unsupported()
    }
}
