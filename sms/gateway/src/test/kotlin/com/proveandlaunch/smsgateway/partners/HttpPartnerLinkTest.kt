package com.proveandlaunch.smsgateway.partners

import com.proveandlaunch.smsgateway.MessageClass
import com.proveandlaunch.smsgateway.PartnerReceipt
import com.proveandlaunch.smsgateway.ReportState
import com.proveandlaunch.smsgateway.billing.Money
import com.proveandlaunch.smsgateway.ops.MemoryAuditSink
import com.proveandlaunch.smsgateway.queue.QueuedMessage
import com.proveandlaunch.smsgateway.text.Network
import com.proveandlaunch.smsgateway.text.SmsText
import com.sun.net.httpserver.HttpServer
import java.net.InetSocketAddress
import java.time.Clock
import java.time.Instant
import java.util.Base64
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Sending through a partner that only has an HTTP API (migration 0107), against a fake partner on this machine:
 * the request is laid out as the profile says, answers map to sent / try elsewhere / failed / unknown, and the
 * partner's reports are read with its own words and checked against its secret address.
 */
class HttpPartnerLinkTest {
    private data class Seen(val path: String, val headers: Map<String, String>, val body: String)
    private val seen = mutableListOf<Seen>()
    @Volatile private var answer: Pair<Int, String> = 200 to """{"messages":[{"messageId":"ab12cd"}]}"""
    private val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 10).apply {
        createContext("/") { ex ->
            val h = ex.requestHeaders.entries.associate { it.key.lowercase() to it.value.first() }
            seen += Seen(ex.requestURI.rawPath, h, ex.requestBody.readAllBytes().toString(Charsets.UTF_8))
            val (status, body) = answer
            val b = body.toByteArray()
            ex.sendResponseHeaders(status, if (b.isEmpty()) -1 else b.size.toLong())
            if (b.isNotEmpty()) ex.responseBody.use { it.write(b) }
            ex.close()
        }
        start()
    }
    private val audit = MemoryAuditSink()

    @AfterTest fun stop() = server.stop(0)

    private fun partner(port: Int = server.address.port, profile: String) =
        Partner("11111111-1111-1111-1111-111111111111", "fake-http", "127.0.0.1", port, false, "acct42", 1, 100, 5, "NGN", "active", kind = "http", httpProfile = profile)
    private fun link(profile: String, reportUrl: String? = "https://gw.example/v1/partner-reports/x/y", port: Int = server.address.port) =
        HttpPartnerLink(partner(port, profile), HttpProfile.parse(profile), "sk_live_secret", audit, Clock.systemUTC(), reportUrl, null, allowLocal = true)
    private fun msg(text: String = "Your code is 1234") = QueuedMessage("ref1", "acct", "tenant-1", MessageClass.TRANSACTIONAL, "BankNG", 2348031234567,
        "NG", Network.MTN, SmsText.fromString(text), Money(0, "UCR"), Instant.now(), Instant.now(), wantsReceipt = true)

    private val JSON_PROFILE = """{"path":"/v1/{system_id}/sms","body":"json","auth":"bearer","to":"destination","from":"sender","text":"sms.text",
        "number":"plus","report_url":"callback","ref":"client_ref","extra":{"channel":"generic"},"id":"messages.0.messageId",
        "report":{"list":"results","id":"messageId","status":"status","error":"error.code","states":{"delivered":"DELIVRD","failed":"UNDELIV"}}}"""

    @Test fun `a message goes as one JSON request with the key, and the partner's id comes back`() {
        val a = link(JSON_PROFILE).submit(msg())
        assertEquals(Attempt.Sent("ab12cd", 1, 1), a)
        val r = seen.single()
        assertEquals("/v1/acct42/sms", r.path)
        assertEquals("Bearer sk_live_secret", r.headers["authorization"])
        assertEquals("""{"channel":"generic","destination":"+2348031234567","sender":"BankNG","sms":{"text":"Your code is 1234"},"client_ref":"ref1","callback":"https://gw.example/v1/partner-reports/x/y"}""", r.body)
    }

    @Test fun `form bodies and a key in its own header work too`() {
        answer = 200 to """{"id":987654}"""
        val p = """{"path":"/send","body":"form","auth":"header","auth_name":"X-API-Key","to":"to","from":"from","text":"text","id":"id","report":{"states":{"DELIVRD":"DELIVRD"}}}"""
        assertEquals(Attempt.Sent("987654", 1, 1), link(p).submit(msg("Hi & bye")))
        val r = seen.single()
        assertEquals("sk_live_secret", r.headers["x-api-key"])
        assertNull(r.headers["authorization"])
        assertEquals("to=2348031234567&from=BankNG&text=Hi+%26+bye", r.body)
    }

    @Test fun `busy answers try elsewhere, unclear ones are never sent twice, refusals fail`() {
        val l = link(JSON_PROFILE)
        answer = 429 to ""; assertIs<Attempt.Temporary>(l.submit(msg()))
        // A 503 may come from a proxy after the partner took it (S-351): unclear, never sent elsewhere.
        answer = 503 to ""; assertEquals(-1, (l.submit(msg()) as Attempt.Permanent).code)
        answer = 302 to ""; assertEquals(-1, (l.submit(msg()) as Attempt.Permanent).code)
        answer = 500 to ""; assertEquals(-1, (l.submit(msg()) as Attempt.Permanent).code)
        answer = 504 to ""; assertEquals(-1, (l.submit(msg()) as Attempt.Permanent).code)
        answer = 400 to """{"error":"bad number"}"""; assertEquals(HttpPartnerLink.HTTP_REFUSED, (l.submit(msg()) as Attempt.Permanent).code)
        // Said yes but gave no id we can store: it went, but can't be traced, so it is unknown and never re-sent.
        answer = 200 to """{"ok":true}"""; assertEquals(-2, (l.submit(msg()) as Attempt.Permanent).code)
        assertTrue(l.isUp())
    }

    /** A partner on a raw socket that answers each request with [reply] exactly as given. */
    private fun rawPartner(reply: String): Int {
        val ss = java.net.ServerSocket(0, 5, java.net.InetAddress.getByName("127.0.0.1"))
        Thread.ofPlatform().daemon(true).start {
            ss.use { while (true) { val c = runCatching { it.accept() }.getOrNull() ?: break
                c.use { sock -> sock.soTimeout = 2_000; val i = sock.getInputStream(); val buf = ByteArray(4096); runCatching { i.read(buf) }
                    sock.getOutputStream().apply { write(reply.toByteArray()); flush() } } } }
        }
        return ss.localPort
    }

    @Test fun `interim answers are skipped and a body cut short is unclear, never a refusal (S-351)`() {
        val ok = rawPartner("HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 35\r\n\r\n{\"messages\":[{\"messageId\":\"zz99\"}]}")
        assertEquals(Attempt.Sent("zz99", 1, 1), link(JSON_PROFILE, port = ok).submit(msg()))
        val short = rawPartner("HTTP/1.1 200 OK\r\nContent-Length: 500\r\n\r\n{\"messages\":")
        assertEquals(-1, (link(JSON_PROFILE, port = short).submit(msg()) as Attempt.Permanent).code)
        val chunk = rawPartner("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n40\r\n{\"messages\"")
        assertEquals(-1, (link(JSON_PROFILE, port = chunk).submit(msg()) as Attempt.Permanent).code)
    }

    @Test fun `a key that can't go in a header is not sent, so the partner rests (S-352)`() {
        val p = """{"auth":"header","auth_name":"X-API-Key","report":{"states":{"DELIVRD":"DELIVRD"}}}"""
        val l = HttpPartnerLink(partner(profile = p), HttpProfile.parse(p), "sk\r\nX-Evil: 1", audit, Clock.systemUTC(), null, null, allowLocal = true)
        repeat(5) { assertIs<Attempt.Temporary>(l.submit(msg())) }
        assertTrue(seen.isEmpty())
        assertTrue(!l.isUp())
    }

    @Test fun `our own machine is refused unless local testing allows it`() {
        val l = HttpPartnerLink(partner(profile = JSON_PROFILE), HttpProfile.parse(JSON_PROFILE), "k", audit, Clock.systemUTC(), null, null, allowLocal = false)
        assertIs<Attempt.Temporary>(l.submit(msg()))
        assertTrue(seen.isEmpty())
    }

    @Test fun `a partner we can't reach rests after five tries, so the router moves on`() {
        val dead = java.net.ServerSocket(0).use { it.localPort }
        val l = link(JSON_PROFILE, port = dead)
        repeat(5) { assertIs<Attempt.Temporary>(l.submit(msg())) }
        assertTrue(!l.isUp())
        assertTrue(audit.events().any { "partner.http_resting" in it })
    }

    @Test fun `delivery reports are read with the partner's own words, words on the way and bad ids are skipped`() {
        val l = link(JSON_PROFILE)
        val got = l.readReports("application/json", """{"results":[
            {"messageId":"ab12cd","status":"Delivered"},
            {"messageId":"ef34","status":"FAILED","error":{"code":"EC_21"}},
            {"messageId":"gh56","status":"PENDING"},
            {"messageId":"has space","status":"delivered"}]}""")
        assertEquals(listOf(PartnerReceipt(partner(profile = JSON_PROFILE).id, "ab12cd", ReportState.DELIVRD, 0),
            PartnerReceipt(partner(profile = JSON_PROFILE).id, "ef34", ReportState.UNDELIV, 21)), got)
        val form = link("""{"report":{"id":"msgid","status":"stat","states":{"DELIVRD":"DELIVRD"}}}""")
        assertEquals(ReportState.DELIVRD, form.readReports("application/x-www-form-urlencoded", "msgid=77&stat=DELIVRD").single().state)
    }

    @Test fun `a client-split part goes to an SMPP partner instead`() {
        val part = msg().let { it.copy(message = it.message.copy(concat = com.proveandlaunch.smsgateway.text.Concat(7, 2, 1))) }
        assertIs<Attempt.Temporary>(link(JSON_PROFILE).submit(part))
        assertTrue(seen.isEmpty())
    }

    @Test fun `profiles that would leak or break requests are refused`() {
        for (bad in listOf("""{"auth":"header","auth_name":"Host"}""", """{"auth":"header"}""", """{"path":"/a/../b"}""", """{"path":"/send?key=1"}""",
                           """{"to":"a b"}""", """{"report":{"states":{"OK":"NOPE"}}}""", """{"body":"xml"}""")) {
            assertFailsWith<IllegalArgumentException>(bad) { HttpProfile.parse(bad) }
        }
    }

    @Test fun `the report address's secret matches the app's, and a wrong one finds nothing`() {
        val key = ByteArray(32) { 7 }
        val tokens = PartnerReportTokens(key)
        // The same value tests/messaging/http-partners.test.ts expects from partnerReportToken.
        assertEquals("TUI3tE5uYALwlo5AfZ078VNzJdsvNNjZOlAMhdKm0TA", tokens.token("11111111-1111-1111-1111-111111111111"))
        val pool = PartnerPool(object : PartnerSource {
            override fun load() = Triple(listOf(partner(profile = JSON_PROFILE)), emptyList<Route>(), emptyList<PartnerPrice>())
            override fun password(partnerId: String) = "sk_live_secret"
        }, {}, audit, Clock.systemUTC(), allowPrivate = true).also { it.reload() }
        val got = mutableListOf<PartnerReceipt>()
        val intake = PartnerReportIntake(pool, tokens, { got += it }, audit)
        val id = "11111111-1111-1111-1111-111111111111"
        val body = """{"results":[{"messageId":"ab12cd","status":"delivered"}]}"""
        assertEquals(404, intake.accept(id, "A".repeat(43), "application/json", body))
        // The route asks this before reading a body (S-346).
        assertTrue(intake.knows(id, tokens.token(id)) && !intake.knows(id, "A".repeat(43)))
        assertEquals(404, intake.accept("22222222-2222-2222-2222-222222222222", tokens.token("22222222-2222-2222-2222-222222222222"), "application/json", body))
        assertEquals(400, intake.accept(id, tokens.token(id), "application/json", "{not json"))
        assertEquals(200, intake.accept(id, tokens.token(id), "application/json", body))
        assertEquals("ab12cd", got.single().partnerRef)
        pool.close()
        assertEquals(Base64.getUrlEncoder().withoutPadding().encodeToString(
            javax.crypto.Mac.getInstance("HmacSHA256").apply { init(javax.crypto.spec.SecretKeySpec(key, "HmacSHA256")) }
                .doFinal("sms-partner-report:$id".toByteArray())), tokens.token(id))
    }
}
