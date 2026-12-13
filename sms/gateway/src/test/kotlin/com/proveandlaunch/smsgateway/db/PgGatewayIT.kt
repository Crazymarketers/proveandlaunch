// End to end against a real Postgres with migration 0083: a customer binds over SMPP, submits, and the message is
// saved, charged in whole credits with the fraction carried, sent, and its progress written back. Then a restart
// picks up what was accepted but not sent. Runs only when SMSGW_IT_OWNER_URL and SMSGW_IT_GW_URL are set (the app's
// test database after `npm test`; see sms/gateway/README.md), so `./gradlew test` works without a database.
package com.proveandlaunch.smsgateway.db

import com.proveandlaunch.smsgateway.Gateway
import com.proveandlaunch.smsgateway.GatewayConfig
import com.proveandlaunch.smsgateway.LoopbackSender
import com.proveandlaunch.smsgateway.MessageClass
import com.proveandlaunch.smsgateway.auth.PasswordHasher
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
import java.util.HexFormat
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class PgGatewayIT {
    private val ownerUrl = System.getenv("SMSGW_IT_OWNER_URL")
    private val gwUrl = System.getenv("SMSGW_IT_GW_URL")
    private val crypto = TenantCrypto(ByteArray(32) { 3 })
    private val password = "Pq7xY2mz"
    private lateinit var tenant: String
    private lateinit var systemId: String
    private lateinit var loginId: String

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
        loginId = one("insert into messaging.smpp_logins(tenant_id, system_id, password_hash, allowed_cidrs) values (?::uuid, ?, ?, '{127.0.0.1/32}') returning id::text",
            tenant, systemId, PasswordHasher.hash(password))!!
        exec("insert into messaging.sender_ids(tenant_id, sender, country, status) values (?::uuid, 'ACME', 'NG', 'approved')", tenant)
        // 2.5 credits a part, so two messages cost 5 credits and one leaves half a credit carried.
        exec("insert into messaging.rate_cards(tenant_id, country, network, class, price_ucr) values (?::uuid, 'NG', '*', '*', 2500000)", tenant)
        exec("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values (?::uuid, ?, 'test top-up', 'purchase')", tenant, credits)
    }

    private fun gateway(db: Db, audit: MemoryAuditSink, status: StatusWriter, recovered: List<com.proveandlaunch.smsgateway.queue.QueuedMessage> = emptyList()): Gateway {
        val clock = Clock.systemUTC()
        return Gateway.start(GatewayConfig(host = "127.0.0.1", port = 0), PgAccountStore(db, clock), PgPriceBook(db, clock), InMemoryLedger(),
            InMemoryDnd(emptySet()), ContentFilter(emptyList()), LoopbackSender(), audit, clock,
            store = PgMessageStore(db, crypto), status = status, recovered = recovered)
    }

    private fun bind(port: Int) = SMPPSession().apply {
        connectAndBind("127.0.0.1", port, BindParameter(BindType.BIND_TRX, systemId, password, "", TypeOfNumber.UNKNOWN, NumberingPlanIndicator.UNKNOWN, null), 5000)
    }

    private fun SMPPSession.send(sender: String = "ACME", to: String = "2348031234567"): String = submitShortMessage(
        // TXN: transactional, so the test doesn't depend on promotional sending hours.
        "TXN", TypeOfNumber.ALPHANUMERIC, NumberingPlanIndicator.UNKNOWN, sender, TypeOfNumber.INTERNATIONAL, NumberingPlanIndicator.ISDN, to,
        ESMClass(), 0, 1, null, null, RegisteredDelivery(SMSCDeliveryReceipt.DEFAULT), 0, GeneralDataCoding(), 0,
        "Your order shipped".toByteArray()).messageId

    private fun balance() = one("select coalesce(sum(delta),0)::text from billing.credit_ledger where tenant_id = ?::uuid", tenant)!!.toInt()
    private fun carry() = one("select coalesce((select ucr from messaging.charge_carry where tenant_id = ?::uuid),0)::text", tenant)!!.toLong()

    /** Db.use lends a connection, so the pool itself is closed here. */
    private fun withDb(block: (Db) -> Unit) { val db = Db(gwUrl!!, null, null); try { block(db) } finally { db.close() } }

    private fun waitFor(what: String, check: () -> Boolean) {
        val until = System.nanoTime() + 5_000_000_000
        while (!check()) { check(System.nanoTime() < until) { "timed out waiting for $what" }; Thread.sleep(50) }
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
                    // A sender name that isn't approved is refused before any charge.
                    val bad = assertFailsWith<NegativeResponseException> { s.send(sender = "OTHER") }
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

    @Test fun `after a restart, accepted messages are sent and ones caught mid-send are marked unknown`() {
        seed(credits = 10)
        withDb { db ->
            val audit = MemoryAuditSink()
            val status = StatusWriter(db, audit)
            // Two messages accepted by a gateway that then stopped: one waiting, one caught while being submitted.
            val waiting = accept(db, "Waiting text")
            val mid = accept(db, "Mid-send text")
            db.use { c -> c.prepareStatement("select messaging.gw_mark(?::jsonb)").use { ps ->
                ps.setString(1, jsonArray(listOf(mapOf("id" to mid.second, "status" to "submitting")))); ps.executeQuery().close() } }
            val recovered = Recovery(db, crypto, status, audit).load(10_000).filter { it.tenantId == tenant }
            assertEquals(listOf(waiting.first), recovered.map { it.messageId })
            assertEquals("Waiting text", recovered.single().message.text)
            assertEquals(MessageClass.TRANSACTIONAL, recovered.single().messageClass)
            gateway(db, audit, status, recovered).use {
                waitFor("recovered message sent") { one("select status from messaging.messages where ref = ?", waiting.first) == "delivered" }
            }
            status.close()
            assertEquals("unknown", one("select status from messaging.messages where ref = ?", mid.first))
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
