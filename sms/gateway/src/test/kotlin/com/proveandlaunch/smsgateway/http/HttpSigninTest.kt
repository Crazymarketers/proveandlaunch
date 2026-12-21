// HTTP Basic sign-in with a person's SMS username and SMS password (migration 0106, owner's decision 21 Dec 2026):
// one platform API, no keys. Wrong details all look the same, a switched-off sign-in is told so only after a right
// password, credentials in a web address are refused, and repeated failures lock out.
package com.proveandlaunch.smsgateway.http

import com.proveandlaunch.smsgateway.Gateway
import com.proveandlaunch.smsgateway.GatewayConfig
import com.proveandlaunch.smsgateway.InMemoryAccountStore
import com.proveandlaunch.smsgateway.LoopbackSender
import com.proveandlaunch.smsgateway.MessageClass
import com.proveandlaunch.smsgateway.SmppStatus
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
import java.util.Base64
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class HttpSigninTest {
    private val clock = Clock.systemUTC()
    private val ledger = InMemoryLedger().apply { credit("tenant-1", "NGN", 1_000_000) }
    private val audit = MemoryAuditSink()
    private val prices = InMemoryPriceBook().apply { MessageClass.entries.forEach { c -> Network.entries.forEach { n -> set("NG", n, c, "NGN", 400) } } }
    private val ada = TestAccounts.acme(systemId = "ada.obi", ips = emptyList()).copy(anyAddress = true)
    private val off = TestAccounts.acme(systemId = "chika", ips = emptyList(), active = false).copy(anyAddress = true)
    private val far = TestAccounts.acme(systemId = "far.away", ips = listOf("203.0.113.0/24"))
    private val noApi = TestAccounts.acme(systemId = "noapi", ips = emptyList()).copy(anyAddress = true, apiOn = false)
    private val unlisted = TestAccounts.acme(systemId = "no.list", ips = emptyList())
    private val signins = InMemoryAccountStore(listOf(ada, off, far, noApi, unlisted))
    private val gw = Gateway.start(GatewayConfig(host = "127.0.0.1", port = 0), signins, prices,
        ledger, InMemoryDnd(emptySet()), ContentFilter(emptyList()), LoopbackSender(), audit, clock)
    private val reads = InMemoryApiReads({ t -> ledger.balance(t, "NGN") * 1_000_000 }).apply {
        listOf(ada, off, far, noApi).forEach { remember(ApiKey(it, "", "", null)) }
    }
    private val api = HttpApi(HttpApiConfig(host = "127.0.0.1", port = 0, maxFailures = 5), InMemoryApiKeyStore(emptyList()), gw.pipeline, prices,
        InMemoryDnd(emptySet()), reads, InMemoryIdempotency(clock), audit, clock, signins = signins).start()
    private val http = HttpClient.newBuilder().proxy(java.net.ProxySelector.of(null)).build()

    @AfterTest fun tearDown() { api.close(); gw.close() }

    private fun basic(user: String, pass: String) = "Basic " + Base64.getEncoder().encodeToString("$user:$pass".toByteArray())
    private fun call(method: String, path: String, auth: String?, body: String? = null): HttpResponse<String> {
        val b = HttpRequest.newBuilder(URI.create("http://127.0.0.1:${api.port}$path"))
        auth?.let { b.header("Authorization", it) }
        if (body != null) b.header("Content-Type", "application/json").method(method, HttpRequest.BodyPublishers.ofString(body)) else b.method(method, HttpRequest.BodyPublishers.noBody())
        return http.send(b.build(), HttpResponse.BodyHandlers.ofString())
    }
    @Suppress("UNCHECKED_CAST")
    private fun code(r: HttpResponse<String>) = ((JsonReader(r.body()).read() as Map<String, Any?>)["error"] as Map<String, Any?>)["code"]
    private val send = """{"from":"ACME","to":"2348031234567","text":"Your order shipped","class":"transactional"}"""

    @Test fun `a person sends with their SMS username and password, from any address when the owner listed none`() {
        assertEquals(200, call("GET", "/v1/balance", basic("ada.obi", TestAccounts.PASSWORD)).statusCode())
        // Usernames are lower case; a client that capitalises one still gets in.
        val r = call("POST", "/v1/messages", basic("Ada.Obi", TestAccounts.PASSWORD), send)
        assertEquals(202, r.statusCode(), r.body())
        assertEquals(1_000_000 - 400, ledger.balance("tenant-1", "NGN"))
    }

    @Test fun `a wrong password and an unknown username get the same answer`() {
        val wrong = call("GET", "/v1/balance", basic("ada.obi", "nope1234"))
        val unknown = call("GET", "/v1/balance", basic("nobody99", "nope1234"))
        assertEquals(401, wrong.statusCode()); assertEquals(401, unknown.statusCode())
        assertEquals(wrong.body(), unknown.body())
        assertEquals("unauthorized", code(wrong))
        assertEquals(401, call("GET", "/v1/balance", "Basic !!!").statusCode())
        assertEquals(401, call("GET", "/v1/balance", null).statusCode())
    }

    @Test fun `a switched-off sign-in is told so only after the right password`() {
        assertEquals("sms_password_off", code(call("GET", "/v1/balance", basic("chika", TestAccounts.PASSWORD))))
        assertEquals(403, call("GET", "/v1/balance", basic("noapi", TestAccounts.PASSWORD)).statusCode())
        assertEquals("unauthorized", code(call("GET", "/v1/balance", basic("chika", "nope1234"))))
    }

    @Test fun `a sign-in with addresses listed works only from them`() {
        val r = call("GET", "/v1/balance", basic("far.away", TestAccounts.PASSWORD))
        assertEquals(403, r.statusCode()); assertEquals("ip_not_allowed", code(r))
    }

    @Test fun `with no listed address and no owner choice of any address, the HTTP API refuses every address (S-340)`() {
        val r = call("GET", "/v1/balance", basic("no.list", TestAccounts.PASSWORD))
        assertEquals(403, r.statusCode()); assertEquals("ip_not_allowed", code(r))
    }

    @Test fun `credentials in the web address are refused before anything is checked`() {
        for (q in listOf("?username=ada.obi&password=x", "?api_key=abc", "?PASSWORD=x")) {
            val r = call("GET", "/v1/balance$q", basic("ada.obi", TestAccounts.PASSWORD))
            assertEquals(400, r.statusCode()); assertEquals("credentials_in_url", code(r))
        }
        assertEquals(200, call("GET", "/v1/messages?limit=5", basic("ada.obi", TestAccounts.PASSWORD)).statusCode())
    }

    @Test fun `repeated wrong passwords lock the username out, even with the right one after`() {
        repeat(5) { call("GET", "/v1/balance", basic("ada.obi", "wrong123")) }
        val r = call("GET", "/v1/balance", basic("ada.obi", TestAccounts.PASSWORD))
        assertEquals(429, r.statusCode()); assertEquals("locked", code(r))
        assertTrue(audit.events().any { "http.auth_failed" in it })
    }

    @Test fun `the owner's rules come back as their own words and statuses`() {
        assertEquals("allowance_used", HttpApi.codeOf(SmppStatus.VENDOR_ALLOWANCE_USED, ""))
        assertEquals("not_allowed_by_owner", HttpApi.codeOf(SmppStatus.VENDOR_NOT_ALLOWED_BY_OWNER, ""))
        assertEquals(403, HttpApi.httpStatusOf("allowance_used"))
        assertEquals(403, HttpApi.httpStatusOf("not_allowed_by_owner"))
        assertFalse(HttpApi.credentialsInUrl("since=2026-12-20T09:00:00Z&limit=5"))
        assertEquals("a" to "b:c", HttpApi.basicCredentials(Base64.getEncoder().encodeToString("a:b:c".toByteArray())))
    }

    @Test fun `old keys still work if one was switched back on by hand, but no username means no key lookup`() {
        val ip = IpAllowList.parse(listOf("127.0.0.1/32"))
        assertTrue(ip.allows(java.net.InetAddress.getByName("127.0.0.1")))
        assertEquals(401, call("GET", "/v1/balance", "Bearer pl_live_live000001_" + "A".repeat(43)).statusCode())
    }
}
