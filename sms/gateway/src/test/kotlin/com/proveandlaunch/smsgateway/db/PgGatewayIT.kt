// End to end against a real Postgres with migration 0085: a customer binds over SMPP, submits, and the message is
// saved, charged in whole credits with the fraction carried, sent, and its progress written back. Then a restart
// picks up what was accepted but not sent. Runs only when SMSGW_IT_OWNER_URL and SMSGW_IT_GW_URL are set (the app's
// test database after `npm test`; see sms/gateway/README.md), so `./gradlew test` works without a database.
package com.proveandlaunch.smsgateway.db

import com.proveandlaunch.smsgateway.Gateway
import com.proveandlaunch.smsgateway.GatewayConfig
import com.proveandlaunch.smsgateway.LoopbackSender
import com.proveandlaunch.smsgateway.MessageSender
import com.proveandlaunch.smsgateway.PartnerReceipt
import com.proveandlaunch.smsgateway.ReportState
import com.proveandlaunch.smsgateway.partners.FakeSmsc
import com.proveandlaunch.smsgateway.partners.PartnerBinds
import com.proveandlaunch.smsgateway.partners.PartnerPool
import com.proveandlaunch.smsgateway.partners.RoutingSender
import com.proveandlaunch.smsgateway.MessageClass
import com.proveandlaunch.smsgateway.auth.PasswordHasher
import com.proveandlaunch.smsgateway.http.HttpApi
import com.proveandlaunch.smsgateway.http.HttpApiConfig
import com.proveandlaunch.smsgateway.http.JsonReader
import com.proveandlaunch.smsgateway.billing.InMemoryLedger
import com.proveandlaunch.smsgateway.ops.MemoryAuditSink
import com.proveandlaunch.smsgateway.policy.ContentFilter
import com.proveandlaunch.smsgateway.policy.InMemoryDnd
import org.jsmpp.bean.BindType
import org.jsmpp.bean.ESMClass
import org.jsmpp.bean.GeneralDataCoding
import org.jsmpp.bean.NumberingPlanIndicator
import org.jsmpp.bean.RegisteredDelivery
import org.jsmpp.bean.SMSCDeliveryReceipt
import org.jsmpp.bean.TypeOfNumber
import org.jsmpp.extra.NegativeResponseException
import org.jsmpp.session.BindParameter
import org.jsmpp.session.SMPPSession
import org.junit.jupiter.api.Assumptions.assumeTrue
import org.junit.jupiter.api.BeforeAll
import org.junit.jupiter.api.TestInstance
import java.security.SecureRandom
import java.sql.DriverManager
import java.time.Clock
import java.time.Instant
import java.util.Base64
import java.util.HexFormat
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class PgGatewayIT {
    private val ownerUrl = System.getenv("SMSGW_IT_OWNER_URL")
    private val gwUrl = System.getenv("SMSGW_IT_GW_URL")
    private val gwPassword = System.getenv("SMSGW_IT_GW_PASSWORD") ?: "smsgw-test-pw"
    private val crypto = TenantCrypto(ByteArray(32) { 3 })
    private val password = "Pq7xY2mz"
    private lateinit var tenant: String
    private lateinit var systemId: String
    private lateinit var loginId: String
    private lateinit var userId: String

    private fun <T> owner(sql: String, vararg args: Any?, read: (java.sql.ResultSet) -> T): T =
        DriverManager.getConnection(ownerUrl).use { c ->
            c.prepareStatement(sql).use { ps ->
                args.forEachIndexed { i, a -> ps.setObject(i + 1, a) }
                ps.execute()
                ps.resultSet?.use { rs -> read(rs) } ?: read.invoke(EMPTY)
            }
        }
    private fun exec(sql: String, vararg args: Any?) { owner(sql, *args) { } }
    private fun one(sql: String, vararg args: Any?): String? = owner(sql, *args) { rs -> if (rs.next()) rs.getString(1) else null }

    @BeforeAll fun needsDatabase() = assumeTrue(ownerUrl != null && gwUrl != null, "set SMSGW_IT_OWNER_URL and SMSGW_IT_GW_URL to run")

    /** A fresh business per test (so tests don't share a balance) with an SMPP login, the sender ACME and a price. */
    private fun seed(credits: Int) {
        val suffix = HexFormat.of().formatHex(ByteArray(4).also(SecureRandom()::nextBytes))
        tenant = one("insert into identity.tenants(name, slug, products) values (?, ?, '{\"prove\":true,\"launch\":true,\"run\":false,\"sms\":true}') returning id::text",
            "Gateway IT $suffix", "gateway-it-$suffix")!!
        systemId = "it$suffix"
        // Every sign-in belongs to a person (migration 0106): here the business's owner.
        userId = one("insert into identity.users(tenant_id, email, name, role, password_hash, status) values (?::uuid, ?, 'IT owner', 'owner', 'x', 'active') returning id::text",
            tenant, "it-$suffix@example.test")!!
        loginId = one("insert into messaging.smpp_logins(tenant_id, user_id, system_id, password_hash, allowed_cidrs) values (?::uuid, ?::uuid, ?, ?, '{127.0.0.1/32}') returning id::text",
            tenant, userId, systemId, PasswordHasher.hash(password))!!
        exec("with b as (insert into messaging.transactional_businesses(tenant_id) values (?::uuid) on conflict do nothing) insert into messaging.sender_ids(tenant_id, sender, country, status, transactional, documents) values (?::uuid, 'ACME', 'NG', 'approved', true, '{company_registration,sender_authorisation}')", tenant, tenant)
        // 2.5 credits a part, so two messages cost 5 credits and one leaves half a credit carried.
        exec("insert into messaging.rate_cards(tenant_id, country, network, class, price_ucr) values (?::uuid, 'NG', '*', '*', 2500000)", tenant)
        exec("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values (?::uuid, ?, 'test top-up', 'purchase')", tenant, credits)
    }

    private fun gateway(db: Db, audit: MemoryAuditSink, status: StatusWriter, filter: ContentFilter = ContentFilter(emptyList()), sweepMs: Long = 30_000,
                        sender: MessageSender = LoopbackSender()): Gateway {
        val clock = Clock.systemUTC()
        return Gateway.start(GatewayConfig(host = "127.0.0.1", port = 0, sweepEveryMs = sweepMs), PgAccountStore(db, clock), PgPriceBook(db, clock), InMemoryLedger(),
            InMemoryDnd(emptySet()), filter, sender, audit, clock,
            store = PgMessageStore(db, crypto), status = status, durable = PgDurable(db, crypto, status, audit, clock))
    }

    private fun bind(port: Int) = SMPPSession().apply {
        connectAndBind("127.0.0.1", port, BindParameter(BindType.BIND_TRX, systemId, password, "", TypeOfNumber.UNKNOWN, NumberingPlanIndicator.UNKNOWN, null), 5000)
    }

    private fun SMPPSession.send(sender: String = "ACME", to: String = "2348031234567", receipt: Boolean = false): String = submitShortMessage(
        // TXN: transactional, so the test doesn't depend on promotional sending hours.
        "TXN", TypeOfNumber.ALPHANUMERIC, NumberingPlanIndicator.UNKNOWN, sender, TypeOfNumber.INTERNATIONAL, NumberingPlanIndicator.ISDN, to,
        ESMClass(), 0, 1, null, null, RegisteredDelivery(if (receipt) SMSCDeliveryReceipt.SUCCESS_FAILURE else SMSCDeliveryReceipt.DEFAULT), 0, GeneralDataCoding(), 0,
        "Your order shipped".toByteArray()).messageId

    private fun balance() = one("select coalesce(sum(delta),0)::text from billing.credit_ledger where tenant_id = ?::uuid", tenant)!!.toInt()
    private fun carry() = one("select coalesce((select ucr from messaging.charge_carry where tenant_id = ?::uuid),0)::text", tenant)!!.toLong()

    /** Db.use lends a connection, so the pool itself is closed here. */
    private fun withDb(block: (Db) -> Unit) { val db = Db(gwUrl!!, "proveandlaunch_smsgw", gwPassword); try { block(db) } finally { db.close() } }

    private fun waitFor(what: String, check: () -> Boolean) {
        val until = System.nanoTime() + 5_000_000_000
        while (!check()) { check(System.nanoTime() < until) { "timed out waiting for $what" }; Thread.sleep(50) }
    }

    @Test fun `prices come in three levels - the business's own, then its shared plan's, then the platform's`() {
        seed(10)
        val suffix = HexFormat.of().formatHex(ByteArray(4).also(SecureRandom()::nextBytes))
        val plan = one("insert into messaging.price_plans(name) values (?) returning id::text", "IT plan $suffix")!!
        exec("insert into messaging.tenant_price_plans(tenant_id, plan_id) values (?::uuid, ?::uuid)", tenant, plan)
        // The plan has an exact MTN marketing price and a GH price; the business's own override is NG * * (seed).
        exec("insert into messaging.rate_cards(plan_id, country, network, class, price_ucr) values (?::uuid, 'NG', 'mtn', 'marketing', 1100000), (?::uuid, 'GH', '*', '*', 4400000)", plan, plan)
        withDb { db ->
            val book = PgPriceBook(db, Clock.systemUTC())
            // The business's own '*' price wins over the plan's exact line: levels first, then detail (as price_for).
            assertEquals(2_500_000L, book.pricePerPart(tenant, "NG", com.proveandlaunch.smsgateway.text.Network.MTN, MessageClass.MARKETING, "NGN"))
            // No override for Ghana: the plan's price.
            assertEquals(4_400_000L, book.pricePerPart(tenant, "GH", null, MessageClass.MARKETING, "NGN"))
            val dbPrice = one("select messaging.price_for(?::uuid, 'GH', 'other', 'marketing')::text", tenant)
            assertEquals("4400000", dbPrice)
        }
    }

    @Test fun `a route with markups prices from the buying price, under the business's own price and over the list price`() {
        seed(10)
        val partner = one("""insert into messaging.partners(name, kind, host, port, tls, system_id, currency, status)
            values ('IT markup ' || gen_random_uuid(), 'smpp', 'smsc.example.test', 2775, true, 'plgw', 'USD', 'active') returning id::text""")!!
        exec("insert into messaging.partner_prices(partner_id, country, network, class, cost_milli_minor) values (?::uuid, 'SZ', '*', '*', 400)", partner)
        exec("insert into messaging.credit_value(currency, minor_per_credit) values ('USD', 10) on conflict do nothing")
        exec("insert into messaging.rate_cards(country, network, class, price_ucr) values ('SZ', '*', '*', 7000000)")
        exec("""insert into messaging.routes(country, network, class, partner_ids, markup_pct, markup_ucr) values ('SZ', '*', '*', array[?::uuid], '{25}', '{0}')
            on conflict (coalesce(tenant_id, '00000000-0000-0000-0000-000000000000'), country, network, class)
            do update set partner_ids = excluded.partner_ids, markup_pct = excluded.markup_pct, markup_ucr = excluded.markup_ucr""", partner)
        withDb { db ->
            val book = PgPriceBook(db, Clock.systemUTC())
            val dbPrice = one("select messaging.price_for(?::uuid, 'SZ', 'other', 'marketing')::text", tenant)!!.toLong()
            // The cost-plus price, not the 7-credit list price, and the gateway's estimate matches the database.
            assertTrue(dbPrice < 7_000_000L)
            assertEquals(dbPrice, book.pricePerPart(tenant, "SZ", null, MessageClass.MARKETING, "NGN"))
        }
        // The business's own route has no markups: the database falls to the list price, and so does the gateway (S-131).
        exec("insert into messaging.routes(tenant_id, country, network, class, partner_ids) values (?::uuid, 'SZ', '*', 'marketing', array[?::uuid])", tenant, partner)
        withDb { db ->
            assertEquals("7000000", one("select messaging.price_for(?::uuid, 'SZ', 'other', 'marketing')::text", tenant))
            assertEquals(7_000_000L, PgPriceBook(db, Clock.systemUTC()).pricePerPart(tenant, "SZ", null, MessageClass.MARKETING, "NGN"))
        }
        exec("delete from messaging.routes where tenant_id = ?::uuid and country = 'SZ'", tenant)
    }

    @Test fun `a submit over SMPP is saved, charged, sent and tracked in the database`() {
        seed(credits = 6)
        withDb { db ->
            val audit = MemoryAuditSink()
            val status = StatusWriter(db, audit)
            gateway(db, audit, status).use { gw ->
                val s = bind(gw.port)
                try {
                    val id1 = s.send()
                    val id2 = s.send()
                    assertTrue(id1.matches(Regex("[0-9a-f]{16}")))
                    // 5 credits whole: nothing carried. 6 - 5 = 1 left.
                    assertEquals(1, balance())
                    assertEquals(0, carry())
                    // The stored text is the business's own ciphertext, readable with its key.
                    val enc = one("select t.text_enc from messaging.message_texts t join messaging.messages m on m.id = t.message_id where m.ref = ?", id1)!!
                    assertEquals("Your order shipped", crypto.decrypt(tenant, id1, enc))
                    // The loopback sender "delivers", and the status writer records it.
                    waitFor("delivered") { one("select status from messaging.messages where ref = ?", id2) == "delivered" }
                    // A sender name that can't be used (bad characters) is refused before any charge.
                    val bad = assertFailsWith<NegativeResponseException> { s.send(sender = "OTHER!") }
                    assertEquals(0x0A, bad.commandStatus)
                    // 2.5 credits but only 1 left: refused, nothing charged.
                    val broke = assertFailsWith<NegativeResponseException> { s.send() }
                    assertEquals(0x403, broke.commandStatus)
                    assertEquals(1, balance())
                } finally { runCatching { s.unbindAndClose() } }
            }
            status.close()
        }
    }

    @Test fun `a number on the unreachable list is accepted, never sent, free when waived, and its receipt says rejected (0094)`() {
        seed(credits = 6)
        val dead = 2348039990000L + SecureRandom().nextInt(9999)
        exec("""insert into messaging.number_reach(msisdn, country, network, failure_days, first_failed_at, last_failed_at)
            values (?, 'NG', 'mtn', 5, now() - interval '20 days', now() - interval '1 day') on conflict (msisdn) do nothing""", dead)
        exec("insert into messaging.reach_businesses(tenant_id, charge_skipped) values (?::uuid, false)", tenant)
        withDb { db ->
            val audit = MemoryAuditSink()
            val status = StatusWriter(db, audit)
            gateway(db, audit, status).use { gw ->
                val receipts = java.util.concurrent.LinkedBlockingQueue<org.jsmpp.bean.DeliverSm>()
                val s = bind(gw.port)
                s.messageReceiverListener = object : org.jsmpp.session.MessageReceiverListener {
                    override fun onAcceptDeliverSm(deliverSm: org.jsmpp.bean.DeliverSm) { receipts.add(deliverSm) }
                    override fun onAcceptAlertNotification(alertNotification: org.jsmpp.bean.AlertNotification) {}
                    override fun onAcceptDataSm(dataSm: org.jsmpp.bean.DataSm, source: org.jsmpp.session.Session): org.jsmpp.session.DataSmResult? = null
                }
                try {
                    val skipped = s.send(to = dead.toString(), receipt = true)
                    // The client gets a message id as for any accepted message, and is charged nothing (waived).
                    assertTrue(skipped.matches(Regex("[0-9a-f]{16}")))
                    assertEquals(6, balance())
                    assertEquals("rejected|skipped:unreachable|0", one("select status || '|' || error_code || '|' || price_ucr from messaging.messages where ref = ?", skipped))
                    assertEquals("2500000", one("select waived_ucr::text from messaging.messages where ref = ?", skipped))
                    // Never in the queue, so never handed to the (loopback) sender.
                    assertEquals(0, gw.queue.size())
                    val r = assertNotNull(receipts.poll(5, java.util.concurrent.TimeUnit.SECONDS))
                    val receipt = r.shortMessageAsDeliveryReceipt
                    assertEquals(skipped, receipt.id)
                    assertEquals(org.jsmpp.util.DeliveryReceiptState.REJECTD, receipt.finalStatus)
                    // A live number still goes out and is charged.
                    val live = s.send()
                    waitFor("delivered") { one("select status from messaging.messages where ref = ?", live) == "delivered" }
                    assertEquals(4, balance())
                } finally { runCatching { s.unbindAndClose() } }
            }
            status.close()
        }
    }

    @Test fun `after a restart, accepted messages are sent and ones caught mid-send are marked unknown`() {
        seed(credits = 10)
        withDb { db ->
            val audit = MemoryAuditSink()
            val status = StatusWriter(db, audit)
            // Two messages accepted by a gateway that then stopped: one waiting, one caught while being submitted.
            val waiting = accept(db, "Waiting text")
            val mid = accept(db, "Mid-send text")
            assertTrue(PgDurable(db, crypto, status, audit, Clock.systemUTC()).claim(mid.second))
            gateway(db, audit, status).use {
                waitFor("recovered message sent") { one("select status from messaging.messages where ref = ?", waiting.first) == "delivered" }
            }
            status.close()
            assertEquals("unknown", one("select status from messaging.messages where ref = ?", mid.first))
        }
    }

    @Test fun `a message is claimed once, so a second sender or a retry never sends it twice (S-032)`() {
        seed(credits = 5)
        withDb { db ->
            val audit = MemoryAuditSink()
            val status = StatusWriter(db, audit)
            val d = PgDurable(db, crypto, status, audit, Clock.systemUTC())
            val m = accept(db, "Once only")
            assertTrue(d.claim(m.second))
            assertFalse(d.claim(m.second))
            status.close()
        }
    }

    @Test fun `a save whose answer was lost returns the first result and charges once (S-031)`() {
        seed(credits = 5)
        withDb { db ->
            val store = PgMessageStore(db, crypto)
            val account = PgAccountStore(db, Clock.systemUTC()).findBySystemId(systemId)!!
            val draft = com.proveandlaunch.smsgateway.accept.Draft("%016x".format(SecureRandom().nextLong()), MessageClass.TRANSACTIONAL, "ACME",
                2348031234567, "NG", com.proveandlaunch.smsgateway.text.Network.MTN, com.proveandlaunch.smsgateway.text.SmsText.fromString("Hi"),
                com.proveandlaunch.smsgateway.billing.Money(2_500_000, UCR), Instant.now(), Instant.now().plusSeconds(3600))
            val first = store.save(account, draft) as com.proveandlaunch.smsgateway.accept.SaveResult.Saved
            val before = balance()
            // The same message again, as after a lost answer: same row, no second charge.
            val again = store.save(account, draft) as com.proveandlaunch.smsgateway.accept.SaveResult.Saved
            assertEquals(first.dbId, again.dbId)
            assertEquals(before, balance())
        }
    }

    @Test fun `a held message stays in the database until released, then the sweep sends it (S-033)`() {
        seed(credits = 5)
        withDb { db ->
            val audit = MemoryAuditSink()
            val status = StatusWriter(db, audit)
            val hold = ContentFilter(listOf(com.proveandlaunch.smsgateway.policy.ContentRule("shipped", com.proveandlaunch.smsgateway.policy.RuleLevel.HOLD)))
            gateway(db, audit, status, hold, sweepMs = 200).use { gw ->
                val s = bind(gw.port)
                try {
                    val ref = s.send()
                    Thread.sleep(500)
                    assertEquals("held", one("select status from messaging.messages where ref = ?", ref))
                    // The super admin releases it (the app's decide_held); the sweep sends messages over a minute old.
                    exec("update messaging.messages set status = 'queued', accepted_at = now() - interval '2 minutes' where ref = ?", ref)
                    waitFor("released message sent") { one("select status from messaging.messages where ref = ?", ref) == "delivered" }
                } finally { runCatching { s.unbindAndClose() } }
            }
            status.close()
        }
    }

    @Test fun `one refused status change doesn't hold back the rest of its batch (S-036)`() {
        seed(credits = 5)
        withDb { db ->
            val audit = MemoryAuditSink()
            val good = accept(db, "Good")
            val status = StatusWriter(db, audit, intervalMs = 1_000)
            // "queued" is refused by gw_mark; written in the same batch as a valid change.
            status.record(good.second, "queued", null)
            status.record(good.second, "failed", "x")
            status.close()
            assertEquals("failed", one("select status from messaging.messages where ref = ?", good.first))
            assertTrue(audit.events().any { it.contains("status.refused") })
        }
    }

    /** The app's encryptSecret format, so the test stores a partner password exactly as the console would. */
    private fun sealPartnerPassword(key: ByteArray, partnerId: String, password: String): String {
        val iv = ByteArray(12).also(SecureRandom()::nextBytes)
        val out = Cipher.getInstance("AES/GCM/NoPadding").apply {
            init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, iv)); updateAAD("sms-partner:$partnerId".toByteArray())
        }.doFinal(password.toByteArray())
        val e = Base64.getUrlEncoder().withoutPadding()
        return listOf("v1", e.encodeToString(iv), e.encodeToString(out.copyOfRange(0, out.size - 16)), e.encodeToString(out.copyOfRange(out.size - 16, out.size))).joinToString(".")
    }

    /** A partner for this test's business only (its own route), with its password sealed under [key]. */
    private fun seedPartner(smsc: FakeSmsc, key: ByteArray): String {
        val id = one("""insert into messaging.partners(name, kind, host, port, tls, system_id, binds, tps, window_size, currency, status)
            values (?, 'smpp', '127.0.0.1', ?, false, 'plgw', 1, 50, 10, 'NGN', 'active') returning id::text""", "IT partner $tenant", smsc.port)!!
        // This fake gives ids in decimal; the restart test reports them in hex, as some partners do (S-042).
        exec("update messaging.partners set report_id_format = 'dec_to_hex' where id = ?::uuid", id)
        exec("update messaging.partners set credentials_enc = ? where id = ?::uuid", sealPartnerPassword(key, id, "partnrpw"), id)
        exec("insert into messaging.routes(tenant_id, country, network, class, partner_ids) values (?::uuid, 'NG', '*', '*', array[?::uuid])", tenant, id)
        exec("insert into messaging.partner_prices(partner_id, country, network, class, cost_milli_minor) values (?::uuid, 'NG', '*', '*', 2000000)", id)
        return id
    }

    @Test fun `a message goes out through a partner from the database, and a report after a restart still settles it`() {
        seed(credits = 6)
        val key = ByteArray(32) { 7 }
        FakeSmsc().use { smsc ->
            val partnerId = seedPartner(smsc, key)
            withDb { db ->
                val audit = MemoryAuditSink()
                val clock = Clock.systemUTC()
                val source = PgPartnerSource(db, key)
                assertEquals("partnrpw", source.password(partnerId))
                // First run: the partner answers but its report hasn't come yet when we stop.
                smsc.reportState = null
                var gw: Gateway? = null
                val status = StatusWriter(db, audit, intervalMs = 100)
                PartnerPool(source, { r -> gw?.receipt(r) }, audit, clock, allowPrivate = true).use { pool ->
                    pool.reload()
                    waitFor("partner bind") { pool.link(partnerId)?.isUp() == true }
                    gw = gateway(db, audit, status, sender = RoutingSender(pool, audit))
                    gw!!.use { g ->
                        val s = bind(g.port)
                        try { s.send() } finally { runCatching { s.unbindAndClose() } }
                        waitFor("submitted to the partner") { one("select status from messaging.messages m where tenant_id = ?::uuid", tenant) == "submitted" }
                    }
                }
                status.close()
                val row = owner("""select r.partner_id::text, r.partner_ref, r.cost_milli_minor, r.cost_currency from messaging.message_routes r
                    join messaging.messages m on m.id = r.message_id where m.tenant_id = ?::uuid""", tenant) { rs -> rs.next(); listOf(rs.getString(1), rs.getString(2), rs.getString(3), rs.getString(4)) }
                assertEquals(partnerId, row[0])
                assertEquals("2000000", row[2])
                assertEquals("NGN", row[3])
                // Second run: memory is empty, so the report is matched through the database. The partner sends it in hex;
                // its link turns that into the stored decimal form by the partner's rule.
                assertEquals(row[1], com.proveandlaunch.smsgateway.partners.PartnerIds.fromReport("dec_to_hex", row[1].toLong().toString(16)))
                val status2 = StatusWriter(db, audit, intervalMs = 100)
                gateway(db, audit, status2).use { g2 ->
                    g2.receipt(PartnerReceipt(partnerId, row[1], ReportState.DELIVRD, 0))
                    waitFor("delivered after restart") { one("select status from messaging.messages where tenant_id = ?::uuid", tenant) == "delivered" }
                }
                status2.close()
                // The stored password opens only as this partner's: copied onto another partner row it would not decrypt.
                assertFailsWith<Exception> { PgPartnerSource.openSecret(SecretKeySpec(key, "AES"), one("select credentials_enc from messaging.partners where id = ?::uuid", partnerId)!!, "sms-partner:00000000-0000-0000-0000-000000000000") }
            }
        }
    }

    @Test fun `the gateway reports each partner's connections, and a partner with none up is marked down once`() {
        seed(credits = 0)
        FakeSmsc().use { smsc ->
            val partnerId = seedPartner(smsc, ByteArray(32) { 7 })
            val gone = java.util.UUID.randomUUID().toString()
            withDb { db ->
                val status = PgPartnerStatus(db)
                // A removed partner in the same report is skipped, not a reason to lose the others.
                status.report(listOf(PartnerBinds(partnerId, 2, 0), PartnerBinds(gone, 1, 1)))
                assertEquals("0", one("select binds_up::text from messaging.partner_status where partner_id = ?::uuid", partnerId))
                val since = one("select down_since::text from messaging.partner_status where partner_id = ?::uuid", partnerId)
                assertNotNull(since)
                assertNull(one("select 1 from messaging.partner_status where partner_id = ?::uuid", gone))
                // Still down: the time it went down is kept, so the alert says how long it has been down.
                status.report(listOf(PartnerBinds(partnerId, 2, 0)))
                assertEquals(since, one("select down_since::text from messaging.partner_status where partner_id = ?::uuid", partnerId))
                status.report(listOf(PartnerBinds(partnerId, 2, 1)))
                assertNull(one("select down_since::text from messaging.partner_status where partner_id = ?::uuid", partnerId))
            }
        }
    }

    @Test fun `a reply from a phone is stored for the business that holds the number, with its text sealed for it`() {
        seed(credits = 0)
        FakeSmsc().use { smsc ->
            val partnerId = seedPartner(smsc, ByteArray(32) { 7 })
            val number = "5" + HexFormat.of().formatHex(ByteArray(3).also(SecureRandom()::nextBytes)).filter { it.isDigit() }.padEnd(4, '1').take(4)
            exec("insert into messaging.reply_numbers(number, country, tenant_id, partner_ids) values (?, 'NG', ?::uuid, array[?::uuid]) on conflict (number) do update set tenant_id = excluded.tenant_id, partner_ids = excluded.partner_ids, moved_at = null",
                number, tenant, partnerId)
            withDb { db ->
                val audit = MemoryAuditSink()
                val inbound = PgInbound(db, crypto, audit, ByteArray(32) { 9 })
                // A national number, sent twice by the partner: one row, made international.
                inbound.save(com.proveandlaunch.smsgateway.PartnerInbound(partnerId, number, "08031234567", "Stop"))
                inbound.save(com.proveandlaunch.smsgateway.PartnerInbound(partnerId, number, "08031234567", "Stop"))
                assertEquals("1", one("select count(*)::text from messaging.inbound_messages where to_number = ? and msisdn = 2348031234567", number))
                val row = one("select id || '|' || tenant_id || '|' || coalesce(keyword, '') || '|' || matched_by || '|' || text_enc from messaging.inbound_messages where to_number = ? order by id desc limit 1", number)!!.split('|')
                assertEquals(listOf(tenant, "stop", "number"), row.subList(1, 4))
                assertEquals("Stop", crypto.decrypt(tenant, "inbound:${row[0]}", row[4]))
                // A number nobody holds: kept without text.
                inbound.save(com.proveandlaunch.smsgateway.PartnerInbound(partnerId, "9$number", "2348031234567", "hello"))
                // Refused for good (a national number with no country to read it by): logged and acknowledged, not thrown.
                inbound.save(com.proveandlaunch.smsgateway.PartnerInbound(partnerId, "8$number", "08031234567", "hi"))
                assertTrue(audit.events().any { it.contains("inbound.refused") })
                assertEquals("none|true", one("select matched_by || '|' || (text_enc is null) from messaging.inbound_messages where to_number = ? order by id desc limit 1", "9$number"))
                // HELP to a number in a country where we answer HELP and STOP (0109): an answer is due once, in the
                // business's words, back on the same partner and from the same number.
                exec("insert into messaging.country_replies(country, replies, shortcode, stop_help) values ('GH', true, true, true) on conflict (country) do update set replies = true, shortcode = true, stop_help = true")
                exec("update messaging.reply_numbers set country = 'GH' where number = ?", number)
                exec("insert into messaging.auto_replies(tenant_id, help_text, updated_by) values (?::uuid, 'Acme: call 0800 000 000.', ?::uuid) on conflict (tenant_id) do update set help_text = excluded.help_text", tenant, tenant)
                val answer = inbound.save(com.proveandlaunch.smsgateway.PartnerInbound(partnerId, number, "233241234567", "help"))
                assertEquals(com.proveandlaunch.smsgateway.AutoReply(partnerId, number, 233241234567, "GH", "Acme: call 0800 000 000."), answer)
                assertNull(inbound.save(com.proveandlaunch.smsgateway.PartnerInbound(partnerId, number, "233241234567", "help")))
                exec("update messaging.reply_numbers set country = 'NG' where number = ?", number)
            }
        }
    }

    @Test fun `a person signs in over HTTP with their SMS username and password, sends as themselves, and their allowance applies`() {
        seed(credits = 20)
        withDb { db ->
            val audit = MemoryAuditSink()
            val status = StatusWriter(db, audit)
            val clock = Clock.systemUTC()
            gateway(db, audit, status).use { gw ->
                HttpApi(HttpApiConfig(host = "127.0.0.1", port = 0), PgApiKeyStore(db, clock), gw.pipeline, PgPriceBook(db, clock), InMemoryDnd(emptySet()),
                    PgApiReads(db), PgIdempotency(db), audit, clock, signins = PgAccountStore(db, clock)).start().use { api ->
                    val http = java.net.http.HttpClient.newBuilder().proxy(java.net.ProxySelector.of(null)).build()
                    val auth = "Basic " + Base64.getEncoder().encodeToString("$systemId:$password".toByteArray())
                    fun call(path: String, body: String): java.net.http.HttpResponse<String> = http.send(
                        java.net.http.HttpRequest.newBuilder(java.net.URI.create("http://127.0.0.1:${api.port}$path")).header("Authorization", auth)
                            .header("Content-Type", "application/json").POST(java.net.http.HttpRequest.BodyPublishers.ofString(body)).build(),
                        java.net.http.HttpResponse.BodyHandlers.ofString())
                    val body = """{"from":"ACME","to":["2348031234567"],"text":"Your order shipped","class":"transactional"}"""

                    val r = call("/v1/messages", body)
                    assertEquals(202, r.statusCode(), r.body())
                    assertEquals("$userId|$loginId|http", one("select sent_by::text || '|' || login_id::text || '|' || door from messaging.messages where tenant_id = ?::uuid", tenant))

                    // The same person as a team member with no allowance: refused before anything is charged.
                    exec("update identity.users set role = 'marketing_member' where id = ?::uuid", userId)
                    val est = JsonReader(call("/v1/messages/estimate", body).body()).read() as Map<*, *>
                    assertEquals(false, est["can_send"])
                    val refused = call("/v1/messages", body)
                    assertEquals(403, refused.statusCode(), refused.body())
                    assertTrue(refused.body().contains("allowance_used"))
                    assertEquals("1", one("select count(*)::text from messaging.messages where tenant_id = ?::uuid", tenant))
                }
            }
        }
    }

    /** Adds an API key for the seeded business and returns the bearer token (secret stored only as its SHA-256). */
    private fun apiKey(mode: String): String {
        val prefix = HexFormat.of().formatHex(ByteArray(5).also(SecureRandom()::nextBytes))
        val secret = Base64.getUrlEncoder().withoutPadding().encodeToString(ByteArray(32).also(SecureRandom()::nextBytes))
        exec("insert into messaging.api_keys(tenant_id, prefix, secret_hash, mode, label) values (?::uuid, ?, ?, ?, 'IT key')",
            tenant, prefix, HttpApi.sha256Hex(secret), mode)
        return "pl_${mode}_${prefix}_$secret"
    }

    @Test fun `a send over the HTTP API is saved, charged, readable by its own key and replayed by Idempotency-Key`() {
        seed(credits = 6)
        val live = apiKey("live")
        val test = apiKey("test")
        withDb { db ->
            val audit = MemoryAuditSink()
            val status = StatusWriter(db, audit)
            val clock = Clock.systemUTC()
            gateway(db, audit, status).use { gw ->
                HttpApi(HttpApiConfig(host = "127.0.0.1", port = 0), PgApiKeyStore(db, clock), gw.pipeline, PgPriceBook(db, clock), InMemoryDnd(emptySet()),
                    PgApiReads(db), PgIdempotency(db), audit, clock).start().use { api ->
                    val http = java.net.http.HttpClient.newBuilder().proxy(java.net.ProxySelector.of(null)).build()
                    fun call(method: String, path: String, token: String, body: String? = null, idem: String? = null): java.net.http.HttpResponse<String> {
                        val b = java.net.http.HttpRequest.newBuilder(java.net.URI.create("http://127.0.0.1:${api.port}$path")).header("Authorization", "Bearer $token")
                        idem?.let { b.header("Idempotency-Key", it) }
                        if (body != null) b.header("Content-Type", "application/json").method(method, java.net.http.HttpRequest.BodyPublishers.ofString(body))
                        else b.method(method, java.net.http.HttpRequest.BodyPublishers.noBody())
                        return http.send(b.build(), java.net.http.HttpResponse.BodyHandlers.ofString())
                    }
                    @Suppress("UNCHECKED_CAST") fun obj(r: java.net.http.HttpResponse<String>) = JsonReader(r.body()).read() as Map<String, Any?>
                    val body = """{"from":"ACME","to":["2348031234567"],"text":"Your order shipped","class":"transactional","reference":"order-1","report_url":"https://hooks.example.com/sms"}"""

                    // A test key checks everything but saves and charges nothing.
                    val t = call("POST", "/v1/messages", test, body)
                    assertEquals(202, t.statusCode(), t.body())
                    assertEquals(true, obj(t)["test"])
                    assertEquals("0", one("select count(*)::text from messaging.messages where tenant_id = ?::uuid", tenant))
                    assertEquals(6, balance())

                    val first = call("POST", "/v1/messages", live, body, idem = "order-1")
                    assertEquals(202, first.statusCode(), first.body())
                    @Suppress("UNCHECKED_CAST") val ref = ((obj(first)["messages"] as List<Map<String, Any?>>)[0]["id"]) as String
                    assertEquals("http", one("select door from messaging.messages where ref = ?", ref))
                    assertEquals("order-1", one("select customer_ref from messaging.messages where ref = ?", ref))
                    assertEquals("https://hooks.example.com/sms", one("select report_url from messaging.messages where ref = ?", ref))
                    // 2.5 credits: 2 whole credits written to the ledger, half a credit carried as owed.
                    assertEquals(4, balance())
                    assertEquals(500_000, carry())

                    // The same request again returns the first answer and charges nothing more.
                    val again = call("POST", "/v1/messages", live, body, idem = "order-1")
                    assertEquals(first.body(), again.body())
                    assertEquals("true", again.headers().firstValue("Idempotent-Replayed").orElse(null))
                    assertEquals("1", one("select count(*)::text from messaging.messages where tenant_id = ?::uuid", tenant))
                    // A different body under the same key is refused.
                    assertEquals(409, call("POST", "/v1/messages", live, body.replace("order-1", "order-2"), idem = "order-1").statusCode())

                    // The business reads its own message; another business's key cannot.
                    val got = call("GET", "/v1/messages/$ref", live)
                    assertEquals(200, got.statusCode(), got.body())
                    assertEquals(ref, obj(got)["id"])
                    assertEquals(1, ((obj(call("GET", "/v1/messages", live))["messages"]) as List<*>).size)
                    val other = tenant
                    seed(credits = 1)
                    val stranger = apiKey("live")
                    assertEquals(404, call("GET", "/v1/messages/$ref", stranger).statusCode())
                    assertEquals("1.000000", obj(call("GET", "/v1/balance", stranger))["credits"])
                    tenant = other
                    assertEquals("3.500000", obj(call("GET", "/v1/balance", live))["credits"])
                }
            }
            status.close()
        }
    }

    @Test fun `a campaign from the web app is released through the gateway, saved, charged and finished`() {
        seed(credits = 10)
        val cid = one("select gen_random_uuid()::text")!!
        exec("insert into messaging.campaigns(id, tenant_id, name, sender, class, text_enc, parts, encoding) values (?::uuid, ?::uuid, 'IT', 'ACME', 'transactional', ?, 1, 'gsm7')",
            cid, tenant, crypto.encrypt(tenant, "campaign:$cid", "Your order shipped"))
        exec("insert into messaging.campaign_recipients(campaign_id, seq, tenant_id, msisdn) values (?::uuid, 1, ?::uuid, 2348031234567), (?::uuid, 2, ?::uuid, 2348031234568)",
            cid, tenant, cid, tenant)
        // Checked against the opt-out list just now (S-180): the gateway takes only numbers screened in the last 15 minutes.
        exec("update messaging.campaigns set status = 'running', start_at = now(), recipients = 2, screened_seq = 2, screened_at = now() where id = ?::uuid", cid)
        withDb { db ->
            val audit = MemoryAuditSink()
            val status = StatusWriter(db, audit)
            gateway(db, audit, status).use { gw ->
                com.proveandlaunch.smsgateway.campaign.CampaignFeeder(PgCampaignStore(db), gw.pipeline, { t, ref, enc -> crypto.decrypt(t, ref, enc) },
                    audit, Clock.systemUTC(), everyMs = 0).use { f ->
                    assertEquals(2, f.runOnce(), audit.events().toString())
                }
                assertEquals("2", one("select count(*)::text from messaging.messages where campaign_id = ?::uuid and door = 'web'", cid))
                assertEquals("done|2", one("select status || '|' || accepted from messaging.campaigns where id = ?::uuid", cid))
                // 2 messages at 2.5 credits: 5 whole credits.
                assertEquals(5, balance())
                // Text and ref from the same row: two separate "limit 1" reads could pick different messages.
                val (enc, ref) = one("select t.text_enc || ' ' || m.ref from messaging.message_texts t join messaging.messages m on m.id = t.message_id where m.campaign_id = ?::uuid order by m.id limit 1", cid)!!
                    .split(' ').let { it[0] to it[1] }
                assertEquals("Your order shipped", crypto.decrypt(tenant, ref, enc))

                // A gateway that stopped after accepting but before marking: the same numbers are taken again and
                // come back as the first acceptance, with no new message and no second charge.
                exec("update messaging.campaign_recipients set state = 0 where campaign_id = ?::uuid", cid)
                exec("update messaging.campaigns set status = 'running', accepted = 0, screened_at = now() where id = ?::uuid", cid)
                com.proveandlaunch.smsgateway.campaign.CampaignFeeder(PgCampaignStore(db), gw.pipeline, { t, r, e -> crypto.decrypt(t, r, e) },
                    audit, Clock.systemUTC(), everyMs = 0).use { f -> assertEquals(2, f.runOnce(), audit.events().toString()) }
                assertEquals("2", one("select count(*)::text from messaging.messages where campaign_id = ?::uuid", cid))
                assertEquals(5, balance())
            }
            status.close()
        }
    }

    /** Accepts one message straight through gw_accept, as a gateway that later stopped would have. */
    private fun accept(db: Db, text: String): Pair<String, Long> {
        val ref = HexFormat.of().formatHex(ByteArray(8).also(SecureRandom()::nextBytes))
        val item = jsonObject(linkedMapOf("ref" to ref, "msisdn" to "2348031234567", "country" to "NG", "network" to "mtn", "class" to "transactional",
            "sender" to "ACME", "parts" to 1, "encoding" to "gsm7", "expires_at" to Instant.now().plusSeconds(3600).toString(),
            "text_enc" to crypto.encrypt(tenant, ref, text)))
        val id = db.use { c -> c.prepareStatement("select (messaging.gw_accept('smpp', ?::uuid, ?::jsonb))->'ids'->>0").use { ps ->
            ps.setString(1, loginId); ps.setString(2, "[$item]"); ps.executeQuery().use { rs -> rs.next(); rs.getString(1) } } }
        return ref to id!!.toLong()
    }

    private companion object {
        /** Stand-in when a statement returns no rows (an insert without `returning`). */
        val EMPTY: java.sql.ResultSet = java.lang.reflect.Proxy.newProxyInstance(PgGatewayIT::class.java.classLoader, arrayOf(java.sql.ResultSet::class.java)) { _, m, _ ->
            when (m.name) { "next" -> false; "close" -> Unit; else -> null }
        } as java.sql.ResultSet
    }
}
