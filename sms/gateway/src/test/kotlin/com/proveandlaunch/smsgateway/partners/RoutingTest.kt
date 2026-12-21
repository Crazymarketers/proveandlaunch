// Sending out through partners end to end, with fake partners: the customer binds to us, we route to a partner,
// fail over when it is busy, stop when it refuses for good, wait when nobody is up, and pass its report back.
package com.proveandlaunch.smsgateway.partners

import com.proveandlaunch.smsgateway.Gateway
import com.proveandlaunch.smsgateway.GatewayConfig
import com.proveandlaunch.smsgateway.InMemoryAccountStore
import com.proveandlaunch.smsgateway.MessageClass
import com.proveandlaunch.smsgateway.TestAccounts
import com.proveandlaunch.smsgateway.billing.InMemoryLedger
import com.proveandlaunch.smsgateway.billing.InMemoryPriceBook
import com.proveandlaunch.smsgateway.ops.MemoryAuditSink
import com.proveandlaunch.smsgateway.policy.ContentFilter
import com.proveandlaunch.smsgateway.policy.InMemoryDnd
import com.proveandlaunch.smsgateway.text.Network
import org.jsmpp.bean.AlertNotification
import org.jsmpp.bean.BindType
import org.jsmpp.bean.DataSm
import org.jsmpp.bean.DeliverSm
import org.jsmpp.bean.ESMClass
import org.jsmpp.bean.GeneralDataCoding
import org.jsmpp.bean.NumberingPlanIndicator
import org.jsmpp.bean.RegisteredDelivery
import org.jsmpp.bean.SMSCDeliveryReceipt
import org.jsmpp.bean.TypeOfNumber
import org.jsmpp.session.BindParameter
import org.jsmpp.session.DataSmResult
import org.jsmpp.session.MessageReceiverListener
import org.jsmpp.session.SMPPSession
import org.jsmpp.session.Session
import org.jsmpp.util.DeliveryReceiptState
import java.time.Clock
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class RoutingTest {
    private val closers = mutableListOf<AutoCloseable>()
    private fun <T : AutoCloseable> T.closeLater() = also { closers += it }
    @AfterTest fun tearDown() { closers.asReversed().forEach { runCatching { it.close() } } }

    private fun partner(id: String, smsc: FakeSmsc, status: String = "active", idFormat: String = "same") =
        Partner(id, "fake-$id", "127.0.0.1", smsc.port, false, "plgw", 1, 100, 10, "NGN", status, idFormat = idFormat)

    /** A gateway whose only route for Nigeria is [order], with fake partners behind it. */
    private fun gateway(partners: List<Partner>, order: List<String>, passwords: Map<String, String> = emptyMap()): Pair<Gateway, MemoryAuditSink> {
        val audit = MemoryAuditSink()
        val clock = Clock.systemUTC()
        var gw: Gateway? = null
        val source = object : PartnerSource {
            override fun load() = Triple(partners, listOf(Route(null, "NG", "*", "*", order)), partners.map { PartnerPrice(it.id, "NG", "*", "*", 2_000_000) })
            override fun password(partnerId: String) = passwords[partnerId] ?: "partnrpw"
        }
        val pool = PartnerPool(source, { r -> gw?.receipt(r) }, audit, clock, allowPrivate = true).closeLater()
        pool.reload()
        val prices = InMemoryPriceBook().apply { MessageClass.entries.forEach { c -> Network.entries.forEach { n -> set("NG", n, c, "NGN", 400) } } }
        gw = Gateway.start(GatewayConfig(host = "127.0.0.1", port = 0), InMemoryAccountStore(listOf(TestAccounts.acme())), prices,
            InMemoryLedger().apply { credit("tenant-1", "NGN", 10_000_000) }, InMemoryDnd(emptySet()), ContentFilter(emptyList()),
            RoutingSender(pool, audit, roundPauseMs = 100), audit, clock).closeLater()
        // Wait for the partners that can bind to do so.
        val until = System.nanoTime() + 5_000_000_000
        while (partners.any { p -> passwords[p.id] == null && pool.link(p.id)?.isUp() != true } && System.nanoTime() < until) Thread.sleep(20)
        return gw to audit
    }

    private fun customer(gw: Gateway, receipts: LinkedBlockingQueue<DeliverSm>) = SMPPSession().closeLater().apply {
        setMessageReceiverListener(object : MessageReceiverListener {
            override fun onAcceptDeliverSm(deliverSm: DeliverSm) { receipts.add(deliverSm) }
            override fun onAcceptAlertNotification(alertNotification: AlertNotification) {}
            override fun onAcceptDataSm(dataSm: DataSm, source: Session): DataSmResult? = null
        })
        connectAndBind("127.0.0.1", gw.port, BindParameter(BindType.BIND_TRX, "acme01", TestAccounts.PASSWORD, "", TypeOfNumber.UNKNOWN, NumberingPlanIndicator.UNKNOWN, null), 5000)
    }

    private fun SMPPSession.send(text: String = "Your order shipped"): String = submitShortMessage(
        "TXN", TypeOfNumber.ALPHANUMERIC, NumberingPlanIndicator.UNKNOWN, "ACME", TypeOfNumber.INTERNATIONAL, NumberingPlanIndicator.ISDN,
        "2348031234567", ESMClass(), 0, 1, null, null, RegisteredDelivery(SMSCDeliveryReceipt.SUCCESS_FAILURE), 0, GeneralDataCoding(), 0,
        text.toByteArray(Charsets.US_ASCII)).messageId

    private fun stateOf(d: DeliverSm) = d.shortMessageAsDeliveryReceipt

    @Test fun `a message goes to the partner and its report comes back to the customer under our id`() {
        val a = FakeSmsc().closeLater()
        val (gw, _) = gateway(listOf(partner("a", a)), listOf("a"))
        val receipts = LinkedBlockingQueue<DeliverSm>()
        val id = customer(gw, receipts).send()
        val r = assertNotNull(receipts.poll(5, TimeUnit.SECONDS))
        assertEquals(id, stateOf(r).id)
        assertEquals(DeliveryReceiptState.DELIVRD, stateOf(r).finalStatus)
        assertEquals(1, a.submits.size)
        assertEquals("ACME", a.submits[0].sourceAddr)
    }

    @Test fun `a busy partner passes the message to the next one`() {
        val a = FakeSmsc().closeLater().apply { behaviour = Behaviour.THROTTLE }
        val b = FakeSmsc().closeLater()
        val (gw, audit) = gateway(listOf(partner("a", a), partner("b", b)), listOf("a", "b"))
        val receipts = LinkedBlockingQueue<DeliverSm>()
        customer(gw, receipts).send()
        assertEquals(DeliveryReceiptState.DELIVRD, stateOf(assertNotNull(receipts.poll(5, TimeUnit.SECONDS))).finalStatus)
        assertEquals(1, a.submits.size)
        assertEquals(1, b.submits.size)
        assertTrue(audit.events().any { it.contains("route.failover") })
    }

    @Test fun `a partner that refuses the number for good ends the message, without trying others`() {
        val a = FakeSmsc().closeLater().apply { behaviour = Behaviour.REFUSE_NUMBER }
        val b = FakeSmsc().closeLater()
        val (gw, _) = gateway(listOf(partner("a", a), partner("b", b)), listOf("a", "b"))
        val receipts = LinkedBlockingQueue<DeliverSm>()
        customer(gw, receipts).send()
        assertEquals(DeliveryReceiptState.UNDELIV, stateOf(assertNotNull(receipts.poll(5, TimeUnit.SECONDS))).finalStatus)
        assertEquals(0, b.submits.size)
    }

    @Test fun `when every partner is busy the message fails after two rounds`() {
        val a = FakeSmsc().closeLater().apply { behaviour = Behaviour.SYSTEM_ERROR }
        val (gw, _) = gateway(listOf(partner("a", a)), listOf("a"))
        val receipts = LinkedBlockingQueue<DeliverSm>()
        customer(gw, receipts).send()
        assertEquals(DeliveryReceiptState.UNDELIV, stateOf(assertNotNull(receipts.poll(5, TimeUnit.SECONDS))).finalStatus)
        assertEquals(2, a.submits.size)
    }

    @Test fun `with no partner up the message waits instead of failing`() {
        val a = FakeSmsc().closeLater()
        val (gw, _) = gateway(listOf(partner("a", a)), listOf("a"), passwords = mapOf("a" to "wrong"))
        val receipts = LinkedBlockingQueue<DeliverSm>()
        customer(gw, receipts).send()
        assertNull(receipts.poll(1500, TimeUnit.MILLISECONDS))
        assertEquals(1, gw.queue.size())
        assertEquals(0, a.submits.size)
    }

    @Test fun `a report given in hex for a decimal id settles the message when the partner is set up that way`() {
        val a = FakeSmsc().closeLater().apply { reportInHex = true }
        val (gw, _) = gateway(listOf(partner("a", a, idFormat = "dec_to_hex")), listOf("a"))
        val receipts = LinkedBlockingQueue<DeliverSm>()
        val id = customer(gw, receipts).send()
        assertEquals(id, stateOf(assertNotNull(receipts.poll(5, TimeUnit.SECONDS))).id)
    }

    @Test fun `without that setting a report in another form is never matched by guessing (S-042)`() {
        val a = FakeSmsc().closeLater().apply { reportInHex = true }
        val (gw, audit) = gateway(listOf(partner("a", a)), listOf("a"))
        val receipts = LinkedBlockingQueue<DeliverSm>()
        customer(gw, receipts).send()
        assertNull(receipts.poll(1_500, TimeUnit.MILLISECONDS))
        assertTrue(audit.events().none { it.contains("receipt.unmatched") }) // still waiting for its second look
    }

    @Test fun `a report on the way is skipped and only the final one reaches the customer (S-048)`() {
        val a = FakeSmsc().closeLater().apply { interimFirst = true }
        val (gw, audit) = gateway(listOf(partner("a", a)), listOf("a"))
        val receipts = LinkedBlockingQueue<DeliverSm>()
        customer(gw, receipts).send()
        assertEquals(DeliveryReceiptState.DELIVRD, stateOf(assertNotNull(receipts.poll(5, TimeUnit.SECONDS))).finalStatus)
        assertNull(receipts.poll(500, TimeUnit.MILLISECONDS))
        assertTrue(audit.events().any { it.contains("receipt.interim") })
    }

    @Test fun `a later part the partner is briefly too busy for is tried again, not lost (S-046)`() {
        val a = FakeSmsc().closeLater().apply { throttleLaterParts = 1 }
        val (gw, _) = gateway(listOf(partner("a", a)), listOf("a"))
        val receipts = LinkedBlockingQueue<DeliverSm>()
        customer(gw, receipts).send("x".repeat(200))
        assertEquals(DeliveryReceiptState.DELIVRD, stateOf(assertNotNull(receipts.poll(5, TimeUnit.SECONDS))).finalStatus)
        assertEquals(3, a.submits.size) // part 1, part 2 throttled, part 2 again
    }

    @Test fun `a message whose later part is refused ends as failed, not delivered (S-046)`() {
        val a = FakeSmsc().closeLater().apply { refuseLaterParts = true }
        val (gw, audit) = gateway(listOf(partner("a", a)), listOf("a"))
        val receipts = LinkedBlockingQueue<DeliverSm>()
        customer(gw, receipts).send("x".repeat(200))
        val r = stateOf(assertNotNull(receipts.poll(5, TimeUnit.SECONDS)))
        assertEquals(DeliveryReceiptState.UNDELIV, r.finalStatus)
        assertTrue(audit.events().any { it.contains("route.partial") })
        assertNull(receipts.poll(500, TimeUnit.MILLISECONDS)) // the first part's own report changes nothing
    }

    @Test fun `in production a partner with neither TLS nor a private line is refused (S-044)`() {
        val a = FakeSmsc().closeLater()
        val audit = MemoryAuditSink()
        val parts = listOf(partner("a", a))
        val source = object : PartnerSource {
            override fun load() = Triple(parts, emptyList<Route>(), emptyList<PartnerPrice>())
            override fun password(partnerId: String) = "partnrpw"
        }
        val pool = PartnerPool(source, {}, audit, Clock.systemUTC(), allowPrivate = true, requireSecure = true).closeLater()
        pool.reload()
        assertNull(pool.link("a"))
        assertTrue(audit.events().any { it.contains("neither TLS nor a private line") })
        // Still reported, as 0 up, so the super admin is told rather than the partner going quiet (S-083).
        assertEquals(listOf(PartnerBinds("a", 1, 0)), pool.status())
    }

    @Test fun `a long message goes in the parts we charged for, with a report asked for the first only`() {
        val a = FakeSmsc().closeLater()
        val (gw, _) = gateway(listOf(partner("a", a)), listOf("a"))
        val receipts = LinkedBlockingQueue<DeliverSm>()
        customer(gw, receipts).send("x".repeat(200))
        assertNotNull(receipts.poll(5, TimeUnit.SECONDS))
        assertEquals(2, a.submits.size)
        assertTrue(a.submits.all { it.esmClass.toInt() and 0x40 != 0 })
        assertEquals(listOf(true, false), a.submits.map { it.registeredDelivery.toInt() != 0 })
    }

    @Test fun `a partner password too long for SMPP is refused when loaded, not retried at every bind`() {
        val a = FakeSmsc().closeLater()
        val (_, audit) = gateway(listOf(partner("a", a)), listOf("a"), passwords = mapOf("a" to "ninechars"))
        assertTrue(audit.events().any { it.contains("partner.refused") && it.contains("too long") })
        Thread.sleep(300)
        assertEquals(0, a.binds.get())
    }

    @Test fun `a partner whose password can't be opened is skipped and the others still bind`() {
        val a = FakeSmsc().closeLater()
        val b = FakeSmsc().closeLater()
        val audit = MemoryAuditSink()
        val parts = listOf(partner("a", a), partner("b", b))
        val source = object : PartnerSource {
            override fun load() = Triple(parts, listOf(Route(null, "NG", "*", "*", listOf("a", "b"))), emptyList<PartnerPrice>())
            override fun password(partnerId: String) = if (partnerId == "a") throw javax.crypto.AEADBadTagException("Tag mismatch") else "partnrpw"
        }
        val pool = PartnerPool(source, {}, audit, Clock.systemUTC(), allowPrivate = true).closeLater()
        pool.reload()
        val until = System.nanoTime() + 5_000_000_000
        while (pool.link("b")?.isUp() != true && System.nanoTime() < until) Thread.sleep(20)
        assertTrue(pool.link("b")?.isUp() == true)
        assertNull(pool.link("a"))
        assertTrue(audit.events().any { it.contains("partner.refused") && it.contains("can't be opened") })
    }

    @Test fun `a demoted partner keeps its connections and moves last, another change still rebinds`() {
        val a = FakeSmsc().closeLater()
        val audit = MemoryAuditSink()
        var parts = listOf(partner("a", a))
        val source = object : PartnerSource {
            override fun load() = Triple(parts, emptyList<Route>(), emptyList<PartnerPrice>())
            override fun password(partnerId: String) = "partnrpw"
        }
        val pool = PartnerPool(source, {}, audit, Clock.systemUTC(), allowPrivate = true).closeLater()
        pool.reload()
        val until = System.nanoTime() + 5_000_000_000
        while (pool.link("a")?.isUp() != true && System.nanoTime() < until) Thread.sleep(20)
        val first = assertNotNull(pool.link("a"))
        parts = listOf(parts[0].copy(status = "demoted"))
        pool.reload()
        assertTrue(pool.link("a") === first, "demotion must not rebind")
        assertEquals("demoted", pool.table().partners["a"]?.status)
        assertTrue(audit.events().none { it.contains("partner.closed") })
        parts = listOf(parts[0].copy(version = "2"))
        pool.reload()
        assertTrue(pool.link("a") !== first, "a changed partner rebinds")
    }

    /** A bound pool over [parts] with one Nigerian route in [order], and the routing sender over it. */
    private fun routing(parts: List<Partner>, order: List<String>, audit: MemoryAuditSink): RoutingSender {
        val source = object : PartnerSource {
            override fun load() = Triple(parts, listOf(Route(null, "NG", "*", "*", order)), parts.map { PartnerPrice(it.id, "NG", "*", "*", 2_000) })
            override fun password(partnerId: String) = "partnrpw"
        }
        val pool = PartnerPool(source, {}, audit, Clock.systemUTC(), allowPrivate = true).closeLater()
        pool.reload()
        val until = System.nanoTime() + 5_000_000_000
        while (parts.any { pool.link(it.id)?.isUp() != true } && System.nanoTime() < until) Thread.sleep(20)
        return RoutingSender(pool, audit, roundPauseMs = 50)
    }

    private var gloCost = 1_500L

    @Test fun `a number that moved network goes down its real network's route, others by prefix (IND-024 G10)`() {
        gloCost = 1_500L
        val mtn = FakeSmsc().closeLater()
        val glo = FakeSmsc().closeLater()
        val audit = MemoryAuditSink()
        val parts = listOf(partner("m", mtn), partner("g", glo))
        val source = object : PartnerSource {
            override fun load() = Triple(parts, listOf(Route(null, "NG", "mtn", "*", listOf("m")), Route(null, "NG", "glo", "*", listOf("g"))),
                listOf(PartnerPrice("m", "NG", "mtn", "*", 2_000), PartnerPrice("g", "NG", "glo", "*", gloCost)))
            override fun password(partnerId: String) = "partnrpw"
        }
        val pool = PartnerPool(source, {}, audit, Clock.systemUTC(), allowPrivate = true).closeLater()
        pool.reload()
        val until = System.nanoTime() + 5_000_000_000
        while (parts.any { pool.link(it.id)?.isUp() != true } && System.nanoTime() < until) Thread.sleep(20)
        val ported = com.proveandlaunch.smsgateway.policy.PortedNumbers()
        val sender = RoutingSender(pool, audit, roundPauseMs = 50, ported = ported)
        assertEquals("m", sender.send(dueMessage(1)).partnerId)
        ported.replace(mapOf(2348031234567L to "glo"))
        val out = sender.send(dueMessage(2))
        assertEquals("g", out.partnerId)
        assertEquals(1_500L, out.cost)
        assertEquals(1, mtn.submits.size); assertEquals(1, glo.submits.size)
        // Dearer on the real network than the price was charged for (S-388): it stays on the prefix's route.
        gloCost = 3_000L
        pool.reload()
        assertEquals("m", sender.send(dueMessage(3)).partnerId)
        // A network with no route of its own keeps the prefix too.
        ported.replace(mapOf(2348031234567L to "airtel"))
        assertEquals("m", sender.send(dueMessage(4)).partnerId)
    }

    private fun dueMessage(id: Long) = com.proveandlaunch.smsgateway.queue.QueuedMessage("ref$id", "acct", "tenant-1", MessageClass.TRANSACTIONAL,
        "BankNG", 2348031234567, "NG", Network.MTN, com.proveandlaunch.smsgateway.text.SmsText.fromString("Your balance is low"),
        com.proveandlaunch.smsgateway.billing.Money(0, "UCR"), java.time.Instant.now(), java.time.Instant.now(), wantsReceipt = false, dbId = id)

    private class Recorded : com.proveandlaunch.smsgateway.StatusSink {
        val submitted = java.util.concurrent.CopyOnWriteArrayList<Pair<Long, String>>()
        val other = java.util.concurrent.CopyOnWriteArrayList<String>()
        override fun record(dbId: Long, status: String, errorCode: String?) { other += status }
        override fun recordSubmitted(dbId: Long, partnerId: String, partnerRef: String, cost: Long?, currency: String?) { submitted += dbId to partnerId }
    }

    @Test fun `a quiet transactional message is re-sent once through another partner, never the first`() {
        val a = FakeSmsc().closeLater()
        val b = FakeSmsc().closeLater()
        val audit = MemoryAuditSink()
        val sender = routing(listOf(partner("a", a), partner("b", b)), listOf("a", "b"), audit)
        val status = Recorded()
        val r = Resender({ listOf(DueResend(dueMessage(7), "a")) }, sender, status, audit)
        assertEquals(1, r.runOnce())
        assertEquals(0, a.submits.size)
        assertEquals(1, b.submits.size)
        assertEquals(listOf(7L to "b"), status.submitted.toList())
        assertTrue(audit.events().any { it.contains("resend.sent") })
    }

    @Test fun `the first partner's reference is let go before the re-send, so its late report goes to the database (S-107)`() {
        val a = FakeSmsc().closeLater()
        val b = FakeSmsc().closeLater()
        val audit = MemoryAuditSink()
        val sender = routing(listOf(partner("a", a), partner("b", b)), listOf("a", "b"), audit)
        val forgotten = mutableListOf<Pair<String, String>>()
        Resender({ listOf(DueResend(dueMessage(9), "a", "ref-a-9")) }, sender, Recorded(), audit, onTaken = { p, r -> forgotten += p to r }).runOnce()
        assertEquals(listOf("a" to "ref-a-9"), forgotten)
    }

    @Test fun `a re-send whose message got its answer while the batch ran is not sent (S-113)`() {
        val a = FakeSmsc().closeLater()
        val b = FakeSmsc().closeLater()
        val audit = MemoryAuditSink()
        val sender = routing(listOf(partner("a", a), partner("b", b)), listOf("a", "b"), audit)
        val status = Recorded()
        val source = object : ResendSource {
            override fun due(limit: Int) = listOf(DueResend(dueMessage(11), "a"), DueResend(dueMessage(12), "a"))
            override fun stillDue(dbId: Long) = dbId != 11L
        }
        assertEquals(1, Resender(source, sender, status, audit).runOnce())
        assertEquals(listOf(12L to "b"), status.submitted.toList())
        assertTrue(audit.events().any { it.contains("resend.skipped") })
    }

    @Test fun `with no other partner the re-send is skipped and the message is left as it was`() {
        val a = FakeSmsc().closeLater()
        val audit = MemoryAuditSink()
        val sender = routing(listOf(partner("a", a)), listOf("a"), audit)
        val status = Recorded()
        assertEquals(0, Resender({ listOf(DueResend(dueMessage(8), "a")) }, sender, status, audit).runOnce())
        assertEquals(0, a.submits.size)
        // Neither submitted nor failed: the first partner's report still decides.
        assertTrue(status.submitted.isEmpty() && status.other.isEmpty())
        assertTrue(audit.events().any { it.contains("resend.not_sent") })
    }

    /** A pool with one partner that hands replies to [onInbound], bound and ready. */
    private fun replyPool(smsc: FakeSmsc, audit: MemoryAuditSink, onInbound: (com.proveandlaunch.smsgateway.PartnerInbound) -> Unit): PartnerPool {
        val source = object : PartnerSource {
            override fun load() = Triple(listOf(partner("a", smsc)), emptyList<Route>(), emptyList<PartnerPrice>())
            override fun password(partnerId: String) = "partnrpw"
        }
        val pool = PartnerPool(source, {}, audit, Clock.systemUTC(), allowPrivate = true, onInbound = onInbound).closeLater()
        pool.reload()
        val until = System.nanoTime() + 5_000_000_000
        while (pool.link("a")?.isUp() != true && System.nanoTime() < until) Thread.sleep(20)
        assertTrue(pool.link("a")?.isUp() == true)
        return pool
    }

    @Test fun `a reply from a phone is read and handed on, in GSM or UCS-2, without its part header`() {
        val a = FakeSmsc().closeLater()
        val got = LinkedBlockingQueue<com.proveandlaunch.smsgateway.PartnerInbound>()
        replyPool(a, MemoryAuditSink()) { got += it }
        a.sendReply("+2348031234567", "33221", "STOP".toByteArray(Charsets.US_ASCII))
        assertEquals(com.proveandlaunch.smsgateway.PartnerInbound("a", "33221", "2348031234567", "STOP"), got.poll(5, TimeUnit.SECONDS))
        a.sendReply("2348031234567", "33221", "Ọjọ́ dáadáa".toByteArray(Charsets.UTF_16BE), dataCoding = 8)
        assertEquals("Ọjọ́ dáadáa", got.poll(5, TimeUnit.SECONDS)?.text)
        // One part of a longer reply: the 6-octet header is skipped.
        val udh = byteArrayOf(5, 0, 3, 7, 2, 1)
        a.sendReply("2348031234567", "33221", udh + "part one".toByteArray(Charsets.US_ASCII),
            esm = org.jsmpp.bean.ESMClass(0x40))
        assertEquals("part one", got.poll(5, TimeUnit.SECONDS)?.text)
    }

    @Test fun `a reply that couldn't be stored is refused so the partner sends it again, and a bad address is dropped`() {
        val a = FakeSmsc().closeLater()
        val audit = MemoryAuditSink()
        val got = LinkedBlockingQueue<com.proveandlaunch.smsgateway.PartnerInbound>()
        replyPool(a, audit) { if (it.text == "fail") throw IllegalStateException("database down"); got += it }
        assertFailsWith<Exception> { a.sendReply("2348031234567", "33221", "fail".toByteArray()) }
        assertTrue(audit.events().any { it.contains("partner.inbound_failed") })
        a.sendReply("12345", "33221", "hi".toByteArray())
        a.sendReply("2348031234567", "33221", "after".toByteArray())
        assertEquals("after", got.poll(5, TimeUnit.SECONDS)?.text)
        assertTrue(audit.events().any { it.contains("partner.inbound_bad_address") })
    }
}
