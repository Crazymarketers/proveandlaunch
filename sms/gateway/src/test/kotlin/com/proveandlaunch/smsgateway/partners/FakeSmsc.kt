// A fake partner (SMSC) for tests: accepts binds, answers submits the way a test asks (accept, throttle, refuse,
// stay silent), and sends delivery reports, early, late, twice or never (sms/design/partner-connections.md, Testing).
package com.proveandlaunch.smsgateway.partners

import org.jsmpp.bean.BroadcastSm
import org.jsmpp.bean.CancelBroadcastSm
import org.jsmpp.bean.CancelSm
import org.jsmpp.bean.DataCoding
import org.jsmpp.bean.DataSm
import org.jsmpp.bean.DeliveryReceipt
import org.jsmpp.bean.ESMClass
import org.jsmpp.bean.GSMSpecificFeature
import org.jsmpp.bean.GeneralDataCoding
import org.jsmpp.bean.MessageMode
import org.jsmpp.bean.MessageType
import org.jsmpp.bean.NumberingPlanIndicator
import org.jsmpp.bean.QueryBroadcastSm
import org.jsmpp.bean.QuerySm
import org.jsmpp.bean.RegisteredDelivery
import org.jsmpp.bean.ReplaceSm
import org.jsmpp.bean.SubmitMulti
import org.jsmpp.bean.SubmitSm
import org.jsmpp.bean.TypeOfNumber
import org.jsmpp.extra.ProcessRequestException
import org.jsmpp.session.BroadcastSmResult
import org.jsmpp.session.DataSmResult
import org.jsmpp.session.QueryBroadcastSmResult
import org.jsmpp.session.QuerySmResult
import org.jsmpp.session.SMPPServerSession
import org.jsmpp.session.SMPPServerSessionListener
import org.jsmpp.session.ServerMessageReceiverListener
import org.jsmpp.session.Session
import org.jsmpp.session.SubmitMultiResult
import org.jsmpp.session.SubmitSmResult
import org.jsmpp.util.DeliveryReceiptState
import java.net.ServerSocket
import java.util.Date
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/** How the fake answers a submit. */
enum class Behaviour { ACCEPT, THROTTLE, REFUSE_NUMBER, SYSTEM_ERROR }

class FakeSmsc(private val systemId: String = "plgw", private val password: String = "partnrpw") : AutoCloseable {
    val port: Int = ServerSocket(0).use { it.localPort }
    @Volatile var behaviour = Behaviour.ACCEPT
    /** Report state to send after each accepted first part, or null for none. */
    @Volatile var reportState: DeliveryReceiptState? = DeliveryReceiptState.DELIVRD
    @Volatile var reportDelayMs = 50L
    /** Ids handed out as decimal numbers but reported in hex, as some partners do. */
    @Volatile var reportInHex = false
    /** How many times to answer "throttled" to parts after the first (each part of a long message is a submit). */
    @Volatile var throttleLaterParts = 0
    /** Refuse every part after the first for good. */
    @Volatile var refuseLaterParts = false
    /** Send an ENROUTE report before the final one, as some partners do. */
    @Volatile var interimFirst = false
    val submits = CopyOnWriteArrayList<SubmitSm>()
    val binds = AtomicInteger()
    private val ids = AtomicInteger(1000)
    private val listener = SMPPServerSessionListener(port)
    private val pool = Executors.newCachedThreadPool { r -> Thread(r).apply { isDaemon = true } }
    @Volatile private var open = true
    private val sessions = CopyOnWriteArrayList<SMPPServerSession>()

    init {
        listener.setMessageReceiverListener(object : ServerMessageReceiverListener {
            override fun onAcceptSubmitSm(submitSm: SubmitSm, source: SMPPServerSession): SubmitSmResult {
                submits += submitSm
                val laterPart = submitSm.registeredDelivery.toInt() == 0 && submitSm.esmClass.toInt() and 0x40 != 0
                if (laterPart && refuseLaterParts) throw ProcessRequestException("refused", 0x0B)
                if (laterPart && throttleLaterParts > 0) { throttleLaterParts--; throw ProcessRequestException("throttled", 0x58) }
                when (behaviour) {
                    Behaviour.THROTTLE -> throw ProcessRequestException("throttled", 0x58)
                    Behaviour.REFUSE_NUMBER -> throw ProcessRequestException("bad number", 0x0B)
                    Behaviour.SYSTEM_ERROR -> throw ProcessRequestException("system error", 0x08)
                    Behaviour.ACCEPT -> {}
                }
                val id = ids.incrementAndGet().toString()
                val state = reportState
                if (state != null && submitSm.registeredDelivery.toInt() != 0) pool.execute {
                    Thread.sleep(reportDelayMs)
                    val reported = if (reportInHex) Integer.toHexString(id.toInt()) else id
                    val states = if (interimFirst) listOf(DeliveryReceiptState.ENROUTE, state) else listOf(state)
                    for (st in states) runCatching {
                        val r = DeliveryReceipt(reported, 1, if (st == DeliveryReceiptState.DELIVRD) 1 else 0, Date(), Date(), st, "000", "")
                        source.deliverShortMessage("", TypeOfNumber.INTERNATIONAL, NumberingPlanIndicator.ISDN, submitSm.destAddress,
                            TypeOfNumber.ALPHANUMERIC, NumberingPlanIndicator.UNKNOWN, submitSm.sourceAddr,
                            ESMClass(MessageMode.DEFAULT, MessageType.SMSC_DEL_RECEIPT, GSMSpecificFeature.DEFAULT), 0, 0,
                            RegisteredDelivery(0), GeneralDataCoding() as DataCoding, r.toString().toByteArray(Charsets.US_ASCII))
                    }
                }
                return SubmitSmResult(org.jsmpp.util.MessageId(id), arrayOf())
            }
            override fun onAcceptSubmitMulti(submitMulti: SubmitMulti, source: SMPPServerSession): SubmitMultiResult = throw ProcessRequestException("no", 3)
            override fun onAcceptQuerySm(querySm: QuerySm, source: SMPPServerSession): QuerySmResult = throw ProcessRequestException("no", 3)
            override fun onAcceptReplaceSm(replaceSm: ReplaceSm, source: SMPPServerSession) = throw ProcessRequestException("no", 3)
            override fun onAcceptCancelSm(cancelSm: CancelSm, source: SMPPServerSession) = throw ProcessRequestException("no", 3)
            override fun onAcceptBroadcastSm(broadcastSm: BroadcastSm, source: SMPPServerSession): BroadcastSmResult = throw ProcessRequestException("no", 3)
            override fun onAcceptCancelBroadcastSm(cancelBroadcastSm: CancelBroadcastSm, source: SMPPServerSession) = throw ProcessRequestException("no", 3)
            override fun onAcceptQueryBroadcastSm(queryBroadcastSm: QueryBroadcastSm, source: SMPPServerSession): QueryBroadcastSmResult = throw ProcessRequestException("no", 3)
            override fun onAcceptDataSm(dataSm: DataSm, source: Session): DataSmResult = throw ProcessRequestException("no", 3)
        })
        Thread { while (open) {
            val s = try { listener.accept() } catch (e: Exception) { break }
            pool.execute {
                runCatching {
                    val req = s.waitForBind(5_000)
                    if (req.systemId == systemId && req.password == password) { req.accept("FAKE"); binds.incrementAndGet(); sessions += s } else req.reject(0x0E)
                }
            }
        } }.apply { isDaemon = true }.start()
    }

    /**
     * Sends a reply from a phone (MO) to the first bound gateway, as a partner would: [from] the phone, [to] the number
     * replied to, the text in [dataCoding] (0 GSM, 8 UCS-2). Throws when the gateway refuses it (a resend is due).
     */
    fun sendReply(from: String, to: String, text: ByteArray, dataCoding: Byte = 0, esm: ESMClass = ESMClass(MessageMode.DEFAULT, MessageType.DEFAULT, GSMSpecificFeature.DEFAULT)) {
        val s = sessions.firstOrNull() ?: error("no gateway bound")
        s.deliverShortMessage("", TypeOfNumber.INTERNATIONAL, NumberingPlanIndicator.ISDN, from,
            TypeOfNumber.UNKNOWN, NumberingPlanIndicator.UNKNOWN, to, esm, 0, 0, RegisteredDelivery(0),
            org.jsmpp.bean.DataCodings.newInstance(dataCoding), text)
    }

    /** Drops every bind, as a partner restart would. */
    fun dropBinds() { sessions.forEach { runCatching { it.close() } }; sessions.clear() }

    override fun close() {
        open = false
        dropBinds()
        runCatching { listener.close() }
        pool.shutdownNow(); pool.awaitTermination(2, TimeUnit.SECONDS)
    }
}
