// A tiny HTTP health check for the uptime monitor. Bound to 127.0.0.1 by default so it is not on the internet;
// a reverse proxy or the host's agent reads it.
package com.proveandlaunch.smsgateway.ops

import com.sun.net.httpserver.HttpServer
import java.net.InetSocketAddress

/** GET /health returns {"status":"ok",...} with counts only, never ids, numbers or text. */
class HealthServer(host: String, port: Int, private val stats: () -> Map<String, Number>) : AutoCloseable {
    private val server = HttpServer.create(InetSocketAddress(host, port), 0).apply {
        createContext("/health") { ex ->
            val ok = ex.requestMethod == "GET"
            val body = if (ok) (mapOf("status" to "\"ok\"") + stats().mapValues { it.value.toString() })
                .entries.joinToString(",", "{", "}") { "\"${it.key}\":${it.value}" } else "{\"error\":\"method not allowed\"}"
            val bytes = body.toByteArray()
            ex.responseHeaders.add("Content-Type", "application/json")
            ex.responseHeaders.add("Cache-Control", "no-store")
            ex.sendResponseHeaders(if (ok) 200 else 405, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        start()
    }

    val port: Int get() = server.address.port

    override fun close() = server.stop(0)
}
