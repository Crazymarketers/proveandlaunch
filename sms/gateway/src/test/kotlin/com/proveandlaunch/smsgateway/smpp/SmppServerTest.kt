// End-to-end tests: a real SMPP client (jSMPP) binds to our server over TCP and TLS, sends messages and gets
// delivery reports back. These are the behaviours a customer's software sees.
package com.proveandlaunch.smsgateway.smpp

import com.proveandlaunch.smsgateway.MessageClass
import com.proveandlaunch.smsgateway.SmppStatus
import com.proveandlaunch.smsgateway.TestAccounts
import com.proveandlaunch.smsgateway.TestGateway
import org.jsmpp.bean.Alphabet
import org.jsmpp.bean.BindType
import org.jsmpp.bean.DeliverSm
import org.jsmpp.bean.ESMClass
import org.jsmpp.bean.GeneralDataCoding
import org.jsmpp.bean.NumberingPlanIndicator
import org.jsmpp.bean.OptionalParameter
import org.jsmpp.bean.RegisteredDelivery
import org.jsmpp.bean.SMSCDeliveryReceipt
import org.jsmpp.bean.TypeOfNumber
import org.jsmpp.extra.NegativeResponseException
import org.jsmpp.session.BindParameter
import org.jsmpp.session.SMPPSession
import org.jsmpp.session.MessageReceiverListener
import org.jsmpp.session.DataSmResult
import org.jsmpp.session.Session
import org.jsmpp.bean.AlertNotification
import org.jsmpp.bean.DataSm
import org.jsmpp.util.DeliveryReceiptState
import org.jsmpp.session.connection.ConnectionFactory
import org.jsmpp.session.connection.socket.SocketConnection
import java.io.IOException
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

class SmppServerTest {
    private val gateways = mutableListOf<TestGateway>()
    private val sessions = mutableListOf<SMPPSession>()

    @AfterTest fun tearDown() {
        sessions.forEach { runCatching { it.unbindAndClose() } }
        gateways.forEach { it.close() }
    }

    private fun gateway(vararg accounts: com.proveandlaunch.smsgateway.SmppAccount, tls: Boolean = false, maxFailures: Int = 5,
                        configure: (com.proveandlaunch.smsgateway.GatewayConfig) -> com.proveandlaunch.smsgateway.GatewayConfig = { it }) =
        TestGateway.start(accounts.toList(), tls = tls, maxFailures = maxFailures, configure = configure).also { gateways += it }

    private fun bind(gw: TestGateway, systemId: String = "acme01", password: String = TestAccounts.PASSWORD, type: BindType = BindType.BIND_TRX,
                     receipts: LinkedBlockingQueue<DeliverSm>? = null, factory: ConnectionFactory? = null): SMPPSession {
        val s = if (factory != null) SMPPSession(factory) else SMPPSession()
        if (receipts != null) s.setMessageReceiverListener(collector(receipts))
        s.connectAndBind("127.0.0.1", gw.port, BindParameter(type, systemId, password, "", TypeOfNumber.UNKNOWN, NumberingPlanIndicator.UNKNOWN, null), 5000)
        sessions += s
        return s
    }

    private fun bindStatus(gw: TestGateway, systemId: String = "acme01", password: String = TestAccounts.PASSWORD): Int {
        val e = assertFailsWith<IOException> { bind(gw, systemId, password) }
        return (e.cause as NegativeResponseException).commandStatus
    }

    private fun SMPPSession.send(text: String = "Hello from Acme", to: String = "2348031234567", serviceType: String = "", receipt: Boolean = true): String {
        val bytes = text.toByteArray(Charsets.US_ASCII)
        // short_message holds at most 254 bytes; longer text goes in the message_payload TLV, as real clients do.
        val (body, extra) = if (bytes.size > 254) ByteArray(0) to arrayOf<OptionalParameter>(OptionalParameter.OctetString(OptionalParameter.Tag.MESSAGE_PAYLOAD.code(), bytes))
            else bytes to emptyArray()
        return submitShortMessage(
            serviceType, TypeOfNumber.ALPHANUMERIC, NumberingPlanIndicator.UNKNOWN, "ACME",
            TypeOfNumber.INTERNATIONAL, NumberingPlanIndicator.ISDN, to, ESMClass(), 0, 1, null, null,
            RegisteredDelivery(if (receipt) SMSCDeliveryReceipt.SUCCESS_FAILURE else SMSCDeliveryReceipt.DEFAULT), 0,
            GeneralDataCoding(Alphabet.ALPHA_DEFAULT), 0, body, *extra,
        ).messageId
    }

    private fun sendStatus(s: SMPPSession, text: String = "Hello from Acme", to: String = "2348031234567"): Int =
        assertFailsWith<NegativeResponseException> { s.send(text, to) }.commandStatus

    @Test fun `the right login binds as transceiver, transmitter or receiver`() {
        val gw = gateway(TestAccounts.acme())
        for (t in listOf(BindType.BIND_TRX, BindType.BIND_TX, BindType.BIND_RX)) {
            assertTrue(bind(gw, type = t).sessionState.isBound)
        }
        assertEquals(3, gw.openBinds("acct-acme01"))
    }

    @Test fun `wrong password, unknown login, wrong address and switched-off login all get the same answer`() {
        val gw = gateway(TestAccounts.acme(), TestAccounts.acme(systemId = "far01", ips = listOf("10.0.0.0/8")), TestAccounts.acme(systemId = "off01", active = false), maxFailures = 50)
        assertEquals(SmppStatus.ESME_RINVPASWD, bindStatus(gw, password = "nope1234"))
        assertEquals(SmppStatus.ESME_RINVPASWD, bindStatus(gw, systemId = "ghost01"))
        assertEquals(SmppStatus.ESME_RINVPASWD, bindStatus(gw, systemId = "far01"))
        assertEquals(SmppStatus.ESME_RINVPASWD, bindStatus(gw, systemId = "off01"))
        assertTrue(gw.audit.events().any { it.contains("\"event\":\"bind.refused\"") && it.contains("\"reason\":\"ip_not_allowed\"") })
        assertTrue(gw.audit.events().none { it.contains("nope1234") }, "passwords never reach the log")
    }

    @Test fun `repeated failures lock the address even for the right password`() {
        val gw = gateway(TestAccounts.acme(), maxFailures = 3)
        repeat(3) { bindStatus(gw, password = "guess$it") }
        assertEquals(SmppStatus.ESME_RINVPASWD, bindStatus(gw))
        assertTrue(gw.audit.events().any { it.contains("\"reason\":\"locked\"") })
    }

    @Test fun `a login cannot open more connections than allowed`() {
        val gw = gateway(TestAccounts.acme(maxBinds = 1))
        bind(gw)
        assertEquals(SmppStatus.ESME_RBINDFAIL, bindStatus(gw))
    }

    @Test fun `a closed connection frees its slot`() {
        val gw = gateway(TestAccounts.acme(maxBinds = 1))
        bind(gw).unbindAndClose()
        waitUntil { gw.openBinds("acct-acme01") == 0 }
        bind(gw)
    }

    @Test fun `an accepted message gets an id and a delivery report on the same connection`() {
        val gw = gateway(TestAccounts.acme())
        val receipts = LinkedBlockingQueue<DeliverSm>()
        val s = bind(gw, receipts = receipts)
        val id = s.send()
        assertTrue(Regex("^[0-9a-f]{16}$").matches(id), id)
        val dlr = assertNotNull(receipts.poll(5, TimeUnit.SECONDS), "no delivery report")
        assertTrue(dlr.isSmscDeliveryReceipt)
        val r = dlr.shortMessageAsDeliveryReceipt
        assertEquals(id, r.id)
        assertEquals(DeliveryReceiptState.DELIVRD, r.finalStatus)
    }

    @Test fun `a spam word is charged and answered as undelivered, and never reaches a partner`() {
        val gw = gateway(TestAccounts.acme())
        val receipts = LinkedBlockingQueue<DeliverSm>()
        val before = gw.ledger.balance("tenant-1", "NGN")
        val id = bind(gw, receipts = receipts).send(text = "Claim your FREE B3T today")
        // The loopback partner would answer "delivered": an undelivered report means the message never went to it.
        val r = assertNotNull(receipts.poll(5, TimeUnit.SECONDS), "no delivery report").shortMessageAsDeliveryReceipt
        assertEquals(id, r.id)
        assertEquals(DeliveryReceiptState.UNDELIV, r.finalStatus)
        assertEquals(before - 400, gw.ledger.balance("tenant-1", "NGN"))
    }

    @Test fun `reports for messages sent on a transmitter wait for a receiver to bind`() {
        val gw = gateway(TestAccounts.acme())
        val id = bind(gw, type = BindType.BIND_TX).send()
        waitUntil { gw.pendingReports("acct-acme01") == 1 }
        val receipts = LinkedBlockingQueue<DeliverSm>()
        bind(gw, type = BindType.BIND_RX, receipts = receipts)
        assertEquals(id, assertNotNull(receipts.poll(5, TimeUnit.SECONDS)).shortMessageAsDeliveryReceipt.id)
    }

    @Test fun `no report is sent when the client did not ask for one`() {
        val gw = gateway(TestAccounts.acme())
        val receipts = LinkedBlockingQueue<DeliverSm>()
        bind(gw, receipts = receipts).send(receipt = false)
        assertEquals(null, receipts.poll(500, TimeUnit.MILLISECONDS))
    }

    @Test fun `sending faster than the login's limit gets the throttled answer`() {
        val gw = gateway(TestAccounts.acme(tps = 1.0))
        val s = bind(gw)
        s.send()
        assertEquals(SmppStatus.ESME_RTHROTTLED, sendStatus(s))
    }

    @Test fun `rule refusals reach the client with our codes`() {
        val gw = gateway(TestAccounts.acme())
        val s = bind(gw)
        assertEquals(SmppStatus.ESME_RINVDSTADR, sendStatus(s, to = "12"))
        assertEquals(SmppStatus.VENDOR_BLOCKED_CONTENT, sendStatus(s, text = "loan approved"))
    }

    @Test fun `a receiver-only connection cannot send`() {
        val gw = gateway(TestAccounts.acme())
        val s = bind(gw, type = BindType.BIND_RX)
        assertFailsWith<Exception> { s.send() }
    }

    @Test fun `long messages sent as one payload are charged per part`() {
        val gw = gateway(TestAccounts.acme())
        val s = bind(gw)
        s.send(text = "a".repeat(300))
        assertEquals(10_000_000 - 2 * 400, gw.ledger.balance("tenant-1", "NGN"))
    }

    @Test fun `TLS connections work and use a modern protocol`() {
        val gw = gateway(TestAccounts.acme(), tls = true)
        val ctx: SSLContext = gw.clientTrust()
        var protocol = ""
        val factory = ConnectionFactory { host, port ->
            val sock = ctx.socketFactory.createSocket(host, port) as SSLSocket
            sock.startHandshake()
            protocol = sock.session.protocol
            SocketConnection(sock)
        }
        assertTrue(bind(gw, factory = factory).sessionState.isBound)
        assertTrue(protocol == "TLSv1.3" || protocol == "TLSv1.2", protocol)
    }

    @Test fun `plain TCP to a TLS port is refused`() {
        val gw = gateway(TestAccounts.acme(), tls = true)
        assertFailsWith<IOException> { bind(gw) }
    }

    @Test fun `one address cannot hold every connection slot`() {
        val gw = gateway(TestAccounts.acme()) { it.copy(maxConnectionsPerIp = 2) }
        val idle = List(2) { java.net.Socket("127.0.0.1", gw.port) }
        try {
            Thread.sleep(200) // let the server accept both idle sockets
            assertFailsWith<IOException> { bind(gw) }
            assertTrue(gw.audit.events().any { it.contains("\"reason\":\"address_full\"") })
        } finally {
            idle.forEach { it.close() }
        }
    }

    @Test fun `a system_id longer than SMPP allows is never cut down to match a login`() {
        val gw = gateway(TestAccounts.acme(systemId = "abcdefghijklmnop"))
        val e = assertFailsWith<IOException> { bind(gw, systemId = "abcdefghijklmnopX") }
        // jSMPP's client may refuse the long id itself; either way no bind happens.
        assertTrue(e.cause is NegativeResponseException || e.message.orEmpty().isNotEmpty())
    }

    @Test fun `unsupported operations are refused cleanly and the connection stays up`() {
        val gw = gateway(TestAccounts.acme())
        val s = bind(gw)
        assertFailsWith<Exception> { s.queryShortMessage("0123456789abcdef", TypeOfNumber.ALPHANUMERIC, NumberingPlanIndicator.UNKNOWN, "ACME") }
        assertTrue(s.sessionState.isBound)
        s.send()
    }

    @Test fun `a PDU claiming a huge length is refused without reserving memory (S-015)`() {
        val gw = gateway(TestAccounts.acme())
        java.net.Socket("127.0.0.1", gw.port).use { sock ->
            val header = java.nio.ByteBuffer.allocate(16).putInt(0x7FFFFFF0).putInt(0x00000009).putInt(0).putInt(1).array()
            sock.getOutputStream().write(header)
            sock.soTimeout = 3000
            assertEquals(-1, sock.getInputStream().read(), "the server closes the connection")
        }
        assertTrue(bind(gw).sessionState.isBound, "and keeps serving everyone else")
    }

    @Test fun `addresses no login allows are closed before any SMPP work (S-018)`() {
        val gw = gateway(TestAccounts.acme(ips = listOf("10.0.0.0/8")))
        assertFailsWith<IOException> { bind(gw) }
        assertTrue(gw.audit.events().any { it.contains("\"reason\":\"address_unknown\"") })
        assertTrue(gw.audit.events().none { it.contains("bind.refused") })
    }

    @Test fun `what was typed as an unknown system_id is not written to the log (S-022)`() {
        val gw = gateway(TestAccounts.acme())
        bindStatus(gw, systemId = "Secret99")
        assertTrue(gw.audit.events().none { it.contains("Secret99") })
        assertTrue(gw.audit.events().any { it.contains("system_id_fp") })
    }

    @Test fun `all message classes are known`() {
        assertEquals(3, MessageClass.entries.size)
    }

    private fun waitUntil(timeoutMs: Long = 5000, check: () -> Boolean) {
        val end = System.currentTimeMillis() + timeoutMs
        while (!check()) {
            if (System.currentTimeMillis() > end) error("condition not met in time")
            Thread.sleep(20)
        }
    }

    private fun collector(q: LinkedBlockingQueue<DeliverSm>) = object : MessageReceiverListener {
        override fun onAcceptDeliverSm(deliverSm: DeliverSm) { q.add(deliverSm) }
        override fun onAcceptAlertNotification(alertNotification: AlertNotification) {}
        override fun onAcceptDataSm(dataSm: DataSm, source: Session): DataSmResult? = null
    }
}
