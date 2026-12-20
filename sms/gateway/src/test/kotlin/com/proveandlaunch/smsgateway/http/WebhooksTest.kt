// Delivery reports to businesses' webhooks: the address rules (no SSRF), the signature businesses check (the same
// as the app's webhookSecret, values computed with Node's crypto) and posting with results recorded for retries.
package com.proveandlaunch.smsgateway.http

import com.proveandlaunch.smsgateway.ops.MemoryAuditSink
import com.sun.net.httpserver.HttpServer
import java.net.InetSocketAddress
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class WebhooksTest {
    private val signer = WebhookSigner(ByteArray(32) { 7 })
    private val received = CopyOnWriteArrayList<Triple<String, String, String>>() // signature, event id, body
    private var answer = 200
    private val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 10).apply {
        createContext("/hook") { ex ->
            received += Triple(ex.requestHeaders.getFirst("PL-Signature"), ex.requestHeaders.getFirst("PL-Event-Id"), ex.requestBody.readAllBytes().decodeToString())
            ex.sendResponseHeaders(answer, -1); ex.close()
        }
        start()
    }
    private val url = "http://127.0.0.1:${server.address.port}/hook"

    private class Store(val jobs: MutableList<WebhookJob>) : WebhookStore {
        val results = mutableListOf<Triple<Long, Boolean, String?>>()
        override fun due(limit: Int, skip: Set<String>) = jobs.filter { it.tenantId !in skip }.take(limit).also { jobs.removeAll(it) }
        override fun done(id: Long, ok: Boolean, error: String?) { results += Triple(id, ok, error) }
    }

    @AfterTest fun tearDown() = server.stop(0)

    @Test fun `only public https addresses are taken`() {
        for (bad in listOf("http://hooks.example.com/x", "https://localhost/x", "https://10.0.0.5/x", "https://169.254.169.254/latest",
            "https://user:pw@hooks.example.com/", "https://hooks.example.com:25/", "https://[fd00::1]/x", "https://[::1]/x", "https://intranet/x",
            "https://203.0.113.9/x", "https://hooks.example.com/#x", "nonsense", "https://" + "a".repeat(500) + ".com"))
            assertNotNull(WebhookUrl.problem(bad), bad)
        for (good in listOf("https://hooks.example.com/sms", "https://hooks.example.com:8443/sms?t=1", "https://8.8.8.8/x"))
            assertNull(WebhookUrl.problem(good), good)
    }

    @Test fun `the signature matches what the app shows the business`() {
        val tenant = "00000000-0000-0000-0000-000000000001"
        assertEquals("whsec_gPpGzbexHv_FPcTbaANfY2p6LrFXBl6XkYPv4hsBFBQ", signer.secret(tenant, 1))
        assertEquals("t=1700000000,v1=e4dcfe6b87591869e0956b8988f3137ff457f29ad4e2d0e7d3cb82f518550e70", signer.header(tenant, 1, 1_700_000_000, "{\"a\":1}"))
    }

    @Test fun `a report is posted signed, and a refusal is recorded for a retry`() {
        val clock = Clock.fixed(Instant.ofEpochSecond(1_700_000_000), ZoneOffset.UTC)
        val store = Store(mutableListOf(WebhookJob(1, "t1", url, """{"event_id":"abc.delivered","id":"abc"}""", 0, 1)))
        WebhookSender(store, signer, WebhookPoster(allowLocal = true), MemoryAuditSink(), clock, everyMs = 3_600_000_000).use { s ->
            assertEquals(1, s.runOnce())
            assertEquals(Triple(1L, true, null as String?), store.results.single())
            val (sig, event, body) = received.single()
            assertEquals(signer.header("t1", 1, 1_700_000_000, body), sig)
            assertEquals("abc.delivered", event)
            assertEquals("""{"event_id":"abc.delivered","id":"abc"}""", body)
            answer = 500
            store.jobs += WebhookJob(2, "t1", url, "{}", 0, 1)
            assertEquals(0, s.runOnce())
            assertEquals(Triple(2L, false, "HTTP 500" as String?), store.results.last())
        }
    }

    @Test fun `a receiver that trickles its answer is cut off at the hard limit (S-059)`() {
        val slow = java.net.ServerSocket(0, 5, java.net.InetAddress.getLoopbackAddress())
        Thread.ofPlatform().daemon(true).start {
            runCatching { slow.accept().use { s -> repeat(100) { s.getOutputStream().write('H'.code); s.getOutputStream().flush(); Thread.sleep(300) } } }
        }
        val poster = WebhookPoster(allowLocal = true, readMs = 1_000, totalMs = 1_500)
        val started = System.nanoTime()
        kotlin.test.assertFails { poster.post("http://127.0.0.1:${slow.localPort}/x", "{}", emptyMap()) }
        assertTrue(System.nanoTime() - started < 4_000_000_000, "took too long")
        poster.close(); slow.close()
    }

    @Test fun `outside local development our own machine is never reached`() {
        val store = Store(mutableListOf(WebhookJob(3, "t1", url.replace("http://", "https://"), "{}", 0, 1),
            WebhookJob(4, "t1", url, "{}", 0, 1)))
        WebhookSender(store, signer, WebhookPoster(allowLocal = false), MemoryAuditSink(), Clock.systemUTC(), everyMs = 3_600_000_000).use { it.runOnce() }
        // The business sees only "could not reach"; the reason stays in our audit log (S-063).
        assertTrue(store.results.all { !it.second && it.third == "could not reach" }, store.results.toString())
        assertTrue(received.isEmpty())
    }
}
