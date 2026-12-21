// Our connections out to one partner (sms/design/partner-connections.md): SMPP transceiver binds, kept alive and
// rebound with growing waits, a submit window per bind, the partner's speed limit, and its delivery reports.
package com.proveandlaunch.smsgateway.partners

import com.proveandlaunch.smsgateway.MessageClass
import com.proveandlaunch.smsgateway.PartnerInbound
import com.proveandlaunch.smsgateway.PartnerReceipt
import com.proveandlaunch.smsgateway.ReportState
import com.proveandlaunch.smsgateway.ops.AuditSink
import com.proveandlaunch.smsgateway.policy.TokenBucket
import com.proveandlaunch.smsgateway.queue.QueuedMessage
import com.proveandlaunch.smsgateway.text.SmsText
import org.jsmpp.bean.AlertNotification
import org.jsmpp.bean.BindType
import org.jsmpp.bean.DataSm
import org.jsmpp.bean.DeliverSm
import org.jsmpp.bean.ESMClass
import org.jsmpp.bean.GSMSpecificFeature
import org.jsmpp.bean.DataCodings
import org.jsmpp.bean.MessageMode
import org.jsmpp.bean.MessageType
import org.jsmpp.bean.NumberingPlanIndicator
import org.jsmpp.bean.OptionalParameter
import org.jsmpp.bean.RegisteredDelivery
import org.jsmpp.bean.SMSCDeliveryReceipt
import org.jsmpp.bean.TypeOfNumber
import org.jsmpp.extra.NegativeResponseException
import org.jsmpp.extra.ProcessRequestException
import org.jsmpp.session.BindParameter
import org.jsmpp.session.DataSmResult
import org.jsmpp.session.MessageReceiverListener
import org.jsmpp.session.SMPPSession
import org.jsmpp.session.Session
import org.jsmpp.session.connection.ConnectionFactory
import org.jsmpp.session.connection.socket.SocketConnection
import org.jsmpp.util.DeliveryReceiptState
import java.time.Clock
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket

/** The result of handing one message to one partner. */
sealed interface Attempt {
    /**
     * Accepted; [ref] is the partner's id for the first part (in our stored form, PartnerIds), which its delivery report
     * will carry. [partsSent] of [partsTotal] parts were taken; fewer means the person got only part of the text.
     */
    data class Sent(val ref: String, val partsSent: Int = 1, val partsTotal: Int = 1) : Attempt
    /** Worth trying another partner (busy, throttled, down, timed out). */
    data class Temporary(val code: Int, val reason: String) : Attempt
    /** The partner says this message can't go (bad number, barred): no failover, it fails. */
    data class Permanent(val code: Int, val reason: String) : Attempt
}

/**
 * One partner. [binds] sessions, each rebound by its own watcher with waits of 1, 2, 4 … 60 seconds; enquire_link every
 * 30 seconds (jSMPP closes a session that stops answering, and the watcher rebinds it). Submits respect the window
 * (at most [Partner.window] waiting per bind) and the partner's messages per second. Never logs the password.
 */
class PartnerLink(
    override val partner: Partner,
    private val password: String,
    private val onReceipt: (PartnerReceipt) -> Unit,
    private val audit: AuditSink,
    private val clock: Clock,
    private val tlsContext: SSLContext? = null,
    private val submitTimeoutMs: Long = 10_000,
    /** Local development and tests only: lets the link connect to loopback and other local addresses. */
    private val allowLocal: Boolean = false,
    /** Waits between tries of a later part the partner was too busy for (finding S-046). */
    private val partRetryMs: LongArray = longArrayOf(200, 500, 1_000),
    /** Replies from phones (MO). It throws when the reply wasn't stored, and the partner is told to send it again. */
    private val onInbound: (PartnerInbound) -> Unit = {},
) : PartnerConnection {
    private inner class Bind(val index: Int) {
        @Volatile var session: SMPPSession? = null
        val window = Semaphore(partner.window)
        val watcher: Thread = Thread.ofPlatform().daemon(true).name("smsgw-partner-${partner.name.take(20)}-$index").unstarted { watch() }

        private fun watch() {
            var wait = 1_000L
            while (open) {
                val s = session
                if (s == null || !s.sessionState.isBound) {
                    runCatching { s?.close() }
                    session = null
                    try {
                        session = connect()
                        wait = 1_000L
                        audit.record("partner.bound", mapOf("partner" to partner.id, "bind" to index))
                    } catch (e: Exception) {
                        audit.record("partner.bind_failed", mapOf("partner" to partner.id, "bind" to index, "error" to e.javaClass.simpleName, "retry_ms" to wait))
                        if (!sleep(wait)) return
                        wait = (wait * 2).coerceAtMost(60_000)
                        continue
                    }
                }
                if (!sleep(1_000)) return
            }
        }
    }

    @Volatile private var open = true
    private val binds = List(partner.binds) { Bind(it) }
    private val next = AtomicInteger()
    private val bucket = TokenBucket(partner.tps.toDouble(), partner.tps.coerceAtLeast(1), clock)
    // Reports and replies a partner may push at us: four times its sending speed, at least 50 a second. More is
    // answered "throttled", so a faulty or hostile partner can't flood the gateway (finding S-043).
    private val inbound = (partner.tps * 4).coerceAtLeast(50).let { TokenBucket(it.toDouble(), it, clock) }
    private val concatRef = AtomicInteger((Math.random() * 255).toInt())

    fun start(): PartnerLink { binds.forEach { it.watcher.start() }; return this }

    /** At least one bind is up. */
    override fun isUp(): Boolean = binds.any { it.session?.sessionState?.isBound == true }

    /** How many binds are up now, for the health report the gateway sends every 30 seconds. */
    override fun bindsUp(): Int = binds.count { it.session?.sessionState?.isBound == true }

    /**
     * One bind. The partner's name is resolved and checked again at every connect, and the socket goes to exactly the
     * address that was checked (findings S-045, DNS rebinding). With TLS the name is still used for SNI and the
     * certificate check. Connect and handshake have their own time limits so a silent host can't hang the watcher.
     */
    private fun connect(): SMPPSession {
        val address = PartnerAddress.resolve(partner.host, allowLocal, partner.privateLink)
        val s = SMPPSession(ConnectionFactory { _, port ->
            val plain = java.net.Socket()
            try {
                plain.connect(java.net.InetSocketAddress(address, port), CONNECT_TIMEOUT_MS)
                if (tlsContext == null) return@ConnectionFactory SocketConnection(plain)
                plain.soTimeout = CONNECT_TIMEOUT_MS
                val sock = tlsContext.socketFactory.createSocket(plain, partner.host, port, true) as SSLSocket
                sock.sslParameters = sock.sslParameters.apply { endpointIdentificationAlgorithm = "HTTPS" } // check the partner's name
                sock.startHandshake()
                plain.soTimeout = 0
                SocketConnection(sock)
            } catch (e: Exception) { runCatching { plain.close() }; throw e }
        })
        s.enquireLinkTimer = 30_000
        s.transactionTimer = submitTimeoutMs
        s.setMessageReceiverListener(receiver)
        s.connectAndBind(partner.host, partner.port, BindParameter(BindType.BIND_TRX, partner.systemId, password, "", TypeOfNumber.UNKNOWN, NumberingPlanIndicator.UNKNOWN, null), 10_000)
        return s
    }

    /**
     * Sends [msg] through one of this partner's binds. Each part goes as its own submit_sm with our concatenation
     * header and takes its own place in the partner's speed limit (finding S-046); the first part's id is the
     * message's id at the partner. A later part the partner is too busy for is tried again on the same bind a few
     * times; if it still can't go, the message is reported as only partly sent. Parts are never moved to another
     * partner once the first is out, which could send the text twice.
     */
    override fun submit(msg: QueuedMessage): Attempt {
        if (!open) return Attempt.Temporary(0x08, "closed")
        // The partner's speed limit: wait up to a second for room, then let the router try someone else.
        if (!take(1_000)) return Attempt.Temporary(0x58, "our limit for this partner")
        val up = binds.filter { it.session?.sessionState?.isBound == true }
        if (up.isEmpty()) return Attempt.Temporary(0x08, "no bind up")
        val bind = up[Math.floorMod(next.getAndIncrement(), up.size)]
        val session = bind.session ?: return Attempt.Temporary(0x08, "no bind up")
        if (!bind.window.tryAcquire(2, TimeUnit.SECONDS)) return Attempt.Temporary(0x14, "window full")
        try {
            val parts = SmsText.encodeParts(msg.message, concatRef.incrementAndGet() and 0xFF)
            var first: String? = null
            var sent = 0
            parts@ for ((i, part) in parts.withIndex()) {
                if (i > 0 && !take(2_000)) { partFailed(msg, i, "our limit for this partner"); break }
                var tries = 0
                while (true) {
                    try {
                        val id = submitPart(session, msg, part, i == 0)
                        if (i == 0) first = id
                        sent++
                        continue@parts
                    } catch (e: NegativeResponseException) {
                        if (i == 0) return classify(e.commandStatus)
                        if (e.commandStatus in TEMPORARY && tries < partRetryMs.size) {
                            if (!sleep(partRetryMs[tries++])) break@parts
                            continue
                        }
                        partFailed(msg, i, "status ${e.commandStatus}")
                        break@parts
                    } catch (e: Exception) {
                        // Timeout or connection lost: for the first part we can't know if it arrived, so it is not retried
                        // elsewhere (that could send twice); the caller records it as unknown.
                        if (i == 0) return Attempt.Permanent(-1, "no answer: ${e.javaClass.simpleName}")
                        partFailed(msg, i, e.javaClass.simpleName)
                        break@parts
                    }
                }
            }
            val raw = first!!
            // An id we can't store would leave the message untraceable (finding S-050): it went, but its end is unknown.
            if (!PartnerIds.valid(raw)) {
                audit.record("partner.bad_id", mapOf("partner" to partner.id, "message" to msg.messageId, "length" to raw.length))
                return Attempt.Permanent(-2, "unusable partner id")
            }
            return Attempt.Sent(PartnerIds.fromSubmit(partner.idFormat, raw), sent, parts.size)
        } finally {
            bind.window.release()
        }
    }

    private fun submitPart(session: SMPPSession, msg: QueuedMessage, part: SmsText.OutPart, first: Boolean): String =
        session.submitShortMessage(
            "", sourceTon(msg.source), NumberingPlanIndicator.UNKNOWN, msg.source,
            TypeOfNumber.INTERNATIONAL, NumberingPlanIndicator.ISDN, msg.destination.toString(),
            ESMClass(MessageMode.DEFAULT, MessageType.DEFAULT, if (part.udh) GSMSpecificFeature.UDHI else GSMSpecificFeature.DEFAULT),
            0, priority(msg.messageClass), null, null,
            // Reports for the first part only: that settles the message, and other parts' reports would be noise.
            RegisteredDelivery(if (first) SMSCDeliveryReceipt.SUCCESS_FAILURE else SMSCDeliveryReceipt.DEFAULT),
            0, DataCodings.newInstance(part.dataCoding.toByte()), 0, part.bytes,
        ).messageId

    private fun partFailed(msg: QueuedMessage, index: Int, why: String) =
        audit.record("partner.part_failed", mapOf("partner" to partner.id, "message" to msg.messageId, "part" to index + 1, "error" to why))

    /** A place in the partner's speed limit, waiting up to [maxWaitMs]. */
    private fun take(maxWaitMs: Long): Boolean {
        val until = System.nanoTime() + maxWaitMs * 1_000_000
        while (!bucket.tryTake()) { if (System.nanoTime() > until || !open) return false; Thread.sleep(5) }
        return true
    }

    private val receiver = object : MessageReceiverListener {
        override fun onAcceptDeliverSm(deliverSm: DeliverSm) {
            if (!inbound.tryTake()) throw ProcessRequestException("throttled", 0x58)
            if (!deliverSm.isSmscDeliveryReceipt) {
                // A reply from a phone (MO). One we can't read is acknowledged and logged (a resend wouldn't help);
                // one we can read but couldn't store is refused with a system error, so the partner sends it again.
                val mo = readInbound(deliverSm) ?: return
                try { onInbound(mo) } catch (e: Exception) {
                    audit.record("partner.inbound_failed", mapOf("partner" to partner.id, "error" to e.javaClass.simpleName))
                    throw ProcessRequestException("not stored", 0x08)
                }
                return
            }
            val receipt = readReceipt(deliverSm) ?: return
            onReceipt(receipt)
        }
        override fun onAcceptAlertNotification(alertNotification: AlertNotification) {}
        override fun onAcceptDataSm(dataSm: DataSm, source: Session): DataSmResult? = null
    }

    /**
     * A reply's addresses and text. Addresses are digits only (a leading + dropped): the number replied to, 3 to 15
     * digits (short codes are short), and the phone, 6 to 15 (a national number starts with 0; kept as text so the 0
     * isn't lost). The text comes from short_message or, when that is
     * empty, the message_payload TLV; a user data header (a part of a longer reply) is skipped; a coding we can't read
     * is kept as an empty text, so the reply (and a STOP we can't see) is still counted. At most 1,600 characters.
     */
    internal fun readInbound(d: DeliverSm): PartnerInbound? {
        val to = d.destAddress?.trim()?.removePrefix("+")
        val from = d.sourceAddr?.trim()?.removePrefix("+")
        if (to == null || from == null || !to.matches(Regex("[0-9]{3,15}")) || !from.matches(Regex("[0-9]{6,15}"))) {
            audit.record("partner.inbound_bad_address", mapOf("partner" to partner.id)); return null
        }
        var bytes: ByteArray = d.shortMessage ?: ByteArray(0)
        if (bytes.isEmpty()) bytes = (d.getOptionalParameter(OptionalParameter.Tag.MESSAGE_PAYLOAD) as? OptionalParameter.OctetString)?.value ?: ByteArray(0)
        if (d.esmClass.toInt() and 0x40 != 0 && bytes.isNotEmpty()) {
            val udhl = bytes[0].toInt() and 0xFF
            bytes = if (udhl + 1 <= bytes.size) bytes.copyOfRange(udhl + 1, bytes.size) else ByteArray(0)
        }
        val text = try { SmsText.decode(bytes, d.dataCoding.toInt()) } catch (e: Exception) {
            audit.record("partner.inbound_unreadable", mapOf("partner" to partner.id)); ""
        }
        return PartnerInbound(partner.id, to, from, text.take(1600))
    }

    /**
     * The receipt's id and state, from the TLVs when present (more reliable), else from the "id:… stat:…" text. A
     * report on the way (ENROUTE, ACCEPTED) is not an answer and is skipped (finding S-048); an id that can't be
     * ours is logged and skipped (S-050). Both are still acknowledged, so the partner doesn't keep resending them.
     */
    private fun readReceipt(d: DeliverSm): PartnerReceipt? {
        val tlvId = (d.getOptionalParameter(OptionalParameter.Tag.RECEIPTED_MESSAGE_ID) as? OptionalParameter.COctetString)?.valueAsString
        val tlvState = (d.getOptionalParameter(OptionalParameter.Tag.MESSAGE_STATE) as? OptionalParameter.Byte)?.value?.toInt()
        val text = runCatching { d.shortMessageAsDeliveryReceipt }.getOrNull()
        val raw = (tlvId?.takeIf { it.isNotBlank() } ?: text?.id)?.trim('\u0000', ' ')
        if (raw == null || !PartnerIds.valid(raw)) { audit.record("receipt.bad_id", mapOf("partner" to partner.id)); return null }
        val state = when {
            tlvState != null -> fromMessageState(tlvState)
            text?.finalStatus != null -> fromReceiptState(text.finalStatus)
            else -> ReportState.UNKNOWN
        }
        if (state == null) { audit.record("receipt.interim", mapOf("partner" to partner.id)); return null }
        val id = PartnerIds.fromReport(partner.idFormat, raw)
        if (id == null) { audit.record("receipt.bad_id", mapOf("partner" to partner.id)); return null }
        val err = text?.error?.trim()?.take(9)?.toIntOrNull() ?: 0
        return PartnerReceipt(partner.id, id, state, err)
    }

    private fun sleep(ms: Long) = try { Thread.sleep(ms); open } catch (_: InterruptedException) { false }

    override fun close() {
        open = false
        for (b in binds) { b.watcher.interrupt(); runCatching { b.session?.unbindAndClose() } }
    }

    companion object {
        /** Partner answers worth trying elsewhere: throttled, queue full, system error, submit failed, temporary app error. */
        private val TEMPORARY = setOf(0x58, 0x14, 0x08, 0x45, 0x64)
        private const val CONNECT_TIMEOUT_MS = 10_000

        fun classify(status: Int): Attempt =
            if (status in TEMPORARY) Attempt.Temporary(status, "partner busy or failing") else Attempt.Permanent(status, "partner refused")

        /** Letters in the sender mean an alphanumeric sender id; digits only, a number. */
        fun sourceTon(source: String): TypeOfNumber =
            if (source.all { it.isDigit() }) (if (source.length <= 6) TypeOfNumber.NETWORK_SPECIFIC else TypeOfNumber.INTERNATIONAL) else TypeOfNumber.ALPHANUMERIC

        /** Codes go first at the partner too, where it honours SMPP priority. */
        fun priority(c: MessageClass): Byte = when (c) { MessageClass.OTP -> 2; MessageClass.TRANSACTIONAL -> 1; MessageClass.MARKETING -> 0 }

        /** SMPP message_state values (SMPP 3.4, 5.3.2.35). Null for states on the way (ENROUTE 1, ACCEPTED 6). */
        fun fromMessageState(v: Int): ReportState? = when (v) {
            1, 6 -> null
            2 -> ReportState.DELIVRD; 3 -> ReportState.EXPIRED; 4 -> ReportState.DELETED; 5 -> ReportState.UNDELIV
            8 -> ReportState.REJECTD; else -> ReportState.UNKNOWN
        }

        fun fromReceiptState(s: DeliveryReceiptState): ReportState? = when (s) {
            DeliveryReceiptState.ENROUTE, DeliveryReceiptState.ACCEPTD -> null
            DeliveryReceiptState.DELIVRD -> ReportState.DELIVRD; DeliveryReceiptState.EXPIRED -> ReportState.EXPIRED
            DeliveryReceiptState.DELETED -> ReportState.DELETED; DeliveryReceiptState.UNDELIV -> ReportState.UNDELIV
            DeliveryReceiptState.REJECTD -> ReportState.REJECTD; else -> ReportState.UNKNOWN
        }
    }
}
