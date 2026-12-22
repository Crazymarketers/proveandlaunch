// The HTTP API end to end over a real socket, with the gateway's own acceptance path and in-memory stores: keys,
// test keys, idempotency, limits, strict input and the same refusals as SMPP (sms/design/http-api.md).
package com.proveandlaunch.smsgateway.http

import com.proveandlaunch.smsgateway.Gateway
import com.proveandlaunch.smsgateway.GatewayConfig
import com.proveandlaunch.smsgateway.InMemoryAccountStore
import com.proveandlaunch.smsgateway.LoopbackSender
import com.proveandlaunch.smsgateway.MessageClass
import com.proveandlaunch.smsgateway.TestAccounts
import com.proveandlaunch.smsgateway.auth.IpAllowList
import com.proveandlaunch.smsgateway.billing.InMemoryLedger
import com.proveandlaunch.smsgateway.billing.InMemoryPriceBook
import com.proveandlaunch.smsgateway.ops.MemoryAuditSink
import com.proveandlaunch.smsgateway.policy.ContentFilter
import com.proveandlaunch.smsgateway.policy.InMemoryDnd
import com.proveandlaunch.smsgateway.text.Network
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.time.Clock
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class HttpApiTest {
    private val clock = Clock.systemUTC()
    private val ledger = InMemoryLedger().apply { credit("tenant-1", "NGN", 1_000_000) }
    private val audit = MemoryAuditSink()
    private val prices = InMemoryPriceBook().apply { MessageClass.entries.forEach { c -> Network.entries.forEach { n -> set("NG", n, c, "NGN", 400) } } }
    private val gw = Gateway.start(GatewayConfig(host = "127.0.0.1", port = 0), InMemoryAccountStore(listOf(TestAccounts.acme())), prices,
        ledger, InMemoryDnd(setOf(2348099999999L)), ContentFilter(emptyList()), LoopbackSender(), audit, clock)
    private val secret = "A".repeat(42) + "b"
    private val testSecret = "T".repeat(42) + "c"
    private fun key(prefix: String, s: String, test: Boolean = false, tps: Double = 100.0, allowed: IpAllowList? = null,
                    classes: Set<MessageClass> = MessageClass.entries.toSet()) = ApiKey(
        TestAccounts.acme(systemId = "api$prefix", tps = tps, classes = classes).copy(id = "key-$prefix", door = "http", test = test),
        prefix, HttpApi.sha256Hex(s), allowed)
    private val keys = listOf(key("live000001", secret), key("test000001", testSecret, test = true), key("slow000001", secret, tps = 1.0),
        key("far0000001", secret, allowed = IpAllowList.parse(listOf("203.0.113.0/24"))),
        key("plain00001", secret, classes = setOf(MessageClass.TRANSACTIONAL, MessageClass.MARKETING)))
    private val reads = InMemoryApiReads({ t -> ledger.balance(t, "NGN") * 1_000_000 }).apply { keys.forEach(::remember) }
    private val api = HttpApi(HttpApiConfig(host = "127.0.0.1", port = 0, maxFailures = 5), InMemoryApiKeyStore(keys), gw.pipeline, prices,
        InMemoryDnd(setOf(2348099999999L)), reads, InMemoryIdempotency(clock), audit, clock).start()
    private val http = HttpClient.newBuilder().proxy(java.net.ProxySelector.of(null)).build()

    @AfterTest fun tearDown() { api.close(); gw.close() }

    private fun call(method: String, path: String, body: String? = null, auth: String? = "Bearer pl_live_live000001_$secret",
                     headers: Map<String, String> = emptyMap(), type: String = "application/json"): HttpResponse<String> {
        val b = HttpRequest.newBuilder(URI.create("http://127.0.0.1:${api.port}$path"))
        auth?.let { b.header("Authorization", it) }
        headers.forEach { (k, v) -> b.header(k, v) }
        if (body != null) b.header("Content-Type", type).method(method, HttpRequest.BodyPublishers.ofString(body)) else b.method(method, HttpRequest.BodyPublishers.noBody())
        return http.send(b.build(), HttpResponse.BodyHandlers.ofString())
    }

    private val send = """{"from":"ACME","to":["2348031234567","08051234567"],"text":"Your order shipped","class":"transactional","reference":"order-9"}"""

    @Suppress("UNCHECKED_CAST")
    private fun obj(r: HttpResponse<String>) = JsonReader(r.body()).read() as Map<String, Any?>
    @Suppress("UNCHECKED_CAST")
    private fun msgs(r: HttpResponse<String>) = obj(r)["messages"] as List<Map<String, Any?>>

    @Test fun `a send to two numbers is accepted and charged through the same rules as SMPP`() {
        val r = call("POST", "/v1/messages", send.replace("}", ""","report_url":"https://hooks.example.com/sms"}"""))
        assertEquals(202, r.statusCode(), r.body())
        val m = msgs(r)
        assertEquals(2, m.size)
        assertTrue(m.all { (it["id"] as String).matches(Regex("[0-9a-f]{16}")) && it["status"] == "queued" })
        assertEquals(1_000_000 - 800, ledger.balance("tenant-1", "NGN"))
        assertEquals("no-store", r.headers().firstValue("Cache-Control").get())
    }

    @Test fun `each number is refused on its own, with the same reasons as SMPP`() {
        val r = call("POST", "/v1/messages", """{"from":"ACME","to":["2348031234567","2348099999999","12"],"text":"Big sale today","class":"marketing"}""")
        assertEquals(202, r.statusCode())
        @Suppress("UNCHECKED_CAST")
        val codes = msgs(r).map { (it["error"] as Map<String, Any?>?)?.get("code") }
        assertEquals(listOf(null, "dnd", "invalid_number"), codes)
        val all = call("POST", "/v1/messages", """{"from":"Not!Ours","to":"2348031234567","text":"hi"}""")
        assertEquals(400, all.statusCode())
        @Suppress("UNCHECKED_CAST")
        assertEquals("sender_not_registered", ((msgs(all)[0]["error"]) as Map<String, Any?>)["code"])
    }

    @Test fun `a wrong key is refused the same way every time, and an address that keeps trying is locked out`() {
        assertEquals(401, call("GET", "/v1/balance", auth = null).statusCode())
        assertEquals(401, call("GET", "/v1/balance", auth = "Bearer pl_live_live000001_${"x".repeat(43)}").statusCode())
        assertEquals(401, call("GET", "/v1/balance", auth = "Bearer pl_test_live000001_$secret").statusCode()) // wrong mode
        repeat(2) { call("GET", "/v1/balance", auth = "Bearer pl_live_nobody0001_$secret") }
        assertEquals(429, call("GET", "/v1/balance").statusCode())
        assertTrue(audit.events().any { it.contains("http.auth_failed") })
    }

    @Test fun `a test key runs every check but saves, charges and sends nothing`() {
        val r = call("POST", "/v1/messages", send, auth = "Bearer pl_test_test000001_$testSecret")
        assertEquals(202, r.statusCode())
        assertTrue(msgs(r).all { it["status"] == "test" && it["id"] == null })
        assertEquals(true, obj(r)["test"])
        assertEquals(1_000_000, ledger.balance("tenant-1", "NGN"))
        assertEquals(0, gw.queue.size())
    }

    @Test fun `the same Idempotency-Key returns the first answer and sends nothing again`() {
        val h = mapOf("Idempotency-Key" to "order-9-try")
        val first = call("POST", "/v1/messages", send, headers = h)
        val again = call("POST", "/v1/messages", send, headers = h)
        assertEquals(202, again.statusCode())
        assertEquals(first.body(), again.body())
        assertEquals("true", again.headers().firstValue("Idempotent-Replayed").get())
        assertEquals(1_000_000 - 800, ledger.balance("tenant-1", "NGN"))
        assertEquals(409, call("POST", "/v1/messages", send.replace("shipped", "delivered"), headers = h).statusCode())
        assertEquals(400, call("POST", "/v1/messages", send, headers = mapOf("Idempotency-Key" to "bad key")).statusCode())
    }

    @Test fun `a key sends only the kinds of message the platform allowed it (S-052)`() {
        val r = call("POST", "/v1/messages", send.replace("transactional", "otp"), auth = "Bearer pl_live_plain00001_$secret")
        assertEquals(403, r.statusCode())
        assertEquals("class_not_allowed", (msgs(r)[0]["error"] as Map<*, *>)["code"])
        assertEquals(1_000_000, ledger.balance("tenant-1", "NGN"))
    }

    @Test fun `once a send was accepted its Idempotency-Key never runs again, even if saving the answer fails (S-053)`() {
        val mem = InMemoryIdempotency(clock)
        val broken = object : IdempotencyStore {
            override fun begin(keyId: String, idemKey: String, requestHash: String) = mem.begin(keyId, idemKey, requestHash)
            override fun finish(keyId: String, idemKey: String, status: Int?, body: String?) { throw IllegalStateException("database away") }
        }
        HttpApi(HttpApiConfig(host = "127.0.0.1", port = 0), InMemoryApiKeyStore(keys), gw.pipeline, prices, InMemoryDnd(emptySet()), reads,
            broken, audit, clock).start().use { other ->
            fun post() = http.send(HttpRequest.newBuilder(URI.create("http://127.0.0.1:${other.port}/v1/messages"))
                .header("Authorization", "Bearer pl_live_live000001_$secret").header("Idempotency-Key", "k1")
                .header("Content-Type", "application/json").POST(HttpRequest.BodyPublishers.ofString(send)).build(), HttpResponse.BodyHandlers.ofString())
            // The client still gets the real answer, not a 500 that would invite a resend.
            assertEquals(202, post().statusCode())
            assertEquals(409, post().statusCode())
            assertEquals(1_000_000 - 800, ledger.balance("tenant-1", "NGN"))
        }
    }

    @Test fun `input is read strictly`() {
        assertEquals(415, call("POST", "/v1/messages", send, type = "text/plain").statusCode())
        assertEquals(400, call("POST", "/v1/messages", "{\"from\":\"ACME\"").statusCode())
        assertEquals(400, call("POST", "/v1/messages", """{"from":"ACME","from":"ACME","to":"2348031234567","text":"x"}""").statusCode())
        val unknown = call("POST", "/v1/messages", """{"from":"ACME","to":"2348031234567","text":"x","colour":"red"}""")
        assertEquals(400, unknown.statusCode())
        assertTrue(unknown.body().contains("colour"))
        // A report address must be public https (S-058 style SSRF rules, checked again before every post).
        assertEquals(400, call("POST", "/v1/messages", """{"from":"ACME","to":"2348031234567","text":"x","report_url":"http://example.com/r"}""").statusCode())
        assertEquals(400, call("POST", "/v1/messages", """{"from":"ACME","to":"2348031234567","text":"x","report_url":"https://169.254.169.254/r"}""").statusCode())
        // Too large: refused before it is read, so the client may see 413 or the connection closed mid-upload.
        val big = runCatching { call("POST", "/v1/messages", "{\"text\":\"" + "a".repeat(600_000) + "\"}").statusCode() }
        assertTrue(big.isFailure || big.getOrNull() == 413)
        assertEquals(400, call("POST", "/v1/messages", """{"from":"ACME","to":"2348031234567","text":"x","send_at":"tomorrow"}""").statusCode())
        assertEquals(404, call("GET", "/v2/anything").statusCode())
        assertEquals(405, call("DELETE", "/v1/balance").statusCode())
        assertEquals(1_000_000, ledger.balance("tenant-1", "NGN"))
    }

    @Test fun `a key's speed limit counts requests and numbers, and a key is used only from its allowed addresses`() {
        // One request a second: a send with more numbers than the key's tps still passes (S-057), the next at once doesn't.
        assertEquals(202, call("POST", "/v1/messages", send, auth = "Bearer pl_live_slow000001_$secret").statusCode())
        assertEquals(429, call("POST", "/v1/messages", send, auth = "Bearer pl_live_slow000001_$secret").statusCode())
        assertEquals(403, call("GET", "/v1/balance", auth = "Bearer pl_live_far0000001_$secret").statusCode())
    }

    @Test fun `a send can wait for a set time, and an estimate prices it per network without sending`() {
        val at = java.time.OffsetDateTime.now().plusDays(2).withNano(0).toString()
        val r = call("POST", "/v1/messages", """{"from":"ACME","to":"2348031234567","text":"Reminder","send_at":"$at"}""")
        assertEquals("scheduled", msgs(r)[0]["status"])
        val tooFar = call("POST", "/v1/messages", """{"from":"ACME","to":"2348031234567","text":"Reminder","send_at":"${java.time.OffsetDateTime.now().plusDays(40)}"}""")
        @Suppress("UNCHECKED_CAST")
        assertEquals("bad_send_at", ((msgs(tooFar)[0]["error"]) as Map<String, Any?>)["code"])
        val before = ledger.balance("tenant-1", "NGN")
        val e = call("POST", "/v1/messages/estimate", """{"from":"ACME","to":["2348031234567","2348051234567","2348099999999","1"],"text":"Sale","class":"marketing"}""")
        assertEquals(200, e.statusCode())
        val est = obj(e)
        @Suppress("UNCHECKED_CAST")
        assertEquals(mapOf("invalid_number" to 1L, "dnd" to 1L, "no_price" to 0L), est["skipped"] as Map<String, Any?>)
        @Suppress("UNCHECKED_CAST")
        assertEquals(2, (est["networks"] as List<*>).size)
        assertEquals(before, ledger.balance("tenant-1", "NGN"))
    }

    @Test fun `the balance is shown in credits`() {
        val r = call("GET", "/v1/balance")
        assertEquals(200, r.statusCode())
        assertEquals("1000000.000000", obj(r)["credits"])
    }
}
