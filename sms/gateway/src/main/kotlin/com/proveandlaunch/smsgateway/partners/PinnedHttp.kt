// A small HTTP/1.1 client for partner APIs that connects to exactly the address it checked. Java's HttpClient
// resolves names itself, so a partner name changed to point at our own network (DNS rebinding) would slip past the
// check; here the name is resolved and checked (PartnerAddress) and the socket goes to that address, as for SMPP
// partners (finding S-045) and business webhooks (WebhookPoster). No redirects, hard time limits, answers capped.
package com.proveandlaunch.smsgateway.partners

import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.InetSocketAddress
import java.net.Socket
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket

/** A partner's answer: its status and at most [PinnedHttp.MAX_BODY] bytes of body. */
data class HttpAnswer(val status: Int, val body: String)

/**
 * Thrown when the request may not have reached the partner (no connection, name not allowed): safe to try another
 * partner. Anything thrown after the request was written is a plain IOException: the partner may have taken it.
 */
class NotSentException(message: String) : java.io.IOException(message)

/**
 * [allowLocal]: development and tests only. [privateLink]: the partner is reached over a private line, so a private
 * address is allowed. TLS checks the certificate against the host name, TLS 1.2 or 1.3 only.
 */
class PinnedHttp(
    private val host: String,
    private val port: Int,
    private val tls: SSLContext?,
    private val allowLocal: Boolean,
    private val privateLink: Boolean,
    private val connectMs: Int = 5_000,
    private val readMs: Int = 10_000,
    private val totalMs: Long = 15_000,
) : AutoCloseable {
    // Closes a request's socket when its time is up, whatever it is doing: a partner trickling bytes can't hold a
    // sending thread past [totalMs].
    private val watchdog = Executors.newSingleThreadScheduledExecutor(Thread.ofPlatform().name("smsgw-partner-http-watchdog").daemon(true).factory())

    /** Sends one request. [headers] must not repeat Host, Content-Length or Connection, which are set here. */
    fun request(method: String, path: String, contentType: String?, body: ByteArray?, headers: Map<String, String>): HttpAnswer {
        // Checked before anything leaves (S-352): a key or profile that can't go in a header is "not sent", so the
        // partner rests and the router moves on, instead of every message ending unknown.
        headers.forEach { (k, v) ->
            if (k.isEmpty() || k.any { it !in '!'..'~' || it == ':' } || v.any { it !in ' '..'~' }) throw NotSentException("bad header")
        }
        val addr = try { PartnerAddress.resolve(host, allowLocal, privateLink) } catch (e: Exception) { throw NotSentException("address: ${e.javaClass.simpleName}") }
        Socket().use { raw ->
            val stop = watchdog.schedule({ runCatching { raw.close() } }, totalMs, TimeUnit.MILLISECONDS)
            try {
                try { raw.connect(InetSocketAddress(addr, port), connectMs) } catch (e: Exception) { throw NotSentException("connect: ${e.javaClass.simpleName}") }
                raw.soTimeout = readMs
                val s: Socket = if (tls != null) (tls.socketFactory.createSocket(raw, host, port, true) as SSLSocket).apply {
                    sslParameters = sslParameters.apply {
                        endpointIdentificationAlgorithm = "HTTPS"
                        protocols = protocols.filter { it == "TLSv1.3" || it == "TLSv1.2" }.toTypedArray()
                        if (!host.contains(':') && !host.matches(Regex("^[0-9.]+$"))) serverNames = listOf(SNIHostName(host))
                    }
                    try { startHandshake() } catch (e: Exception) { throw NotSentException("tls: ${e.javaClass.simpleName}") }
                } else raw
                val hostHeader = if ((tls != null && port == 443) || (tls == null && port == 80)) host else "$host:$port"
                val head = buildString {
                    append(method).append(' ').append(path).append(" HTTP/1.1\r\n")
                    append("Host: ").append(hostHeader).append("\r\n")
                    if (contentType != null) append("Content-Type: ").append(contentType).append("\r\n")
                    append("Content-Length: ").append(body?.size ?: 0).append("\r\n")
                    append("Accept: application/json\r\n")
                    append("User-Agent: ProveAndLaunch-SMS/1\r\n")
                    append("Connection: close\r\n")
                    // Checked above: printable ASCII only, so no value can add a header line of its own.
                    headers.forEach { (k, v) -> append(k).append(": ").append(v).append("\r\n") }
                    append("\r\n")
                }
                s.getOutputStream().apply { write(head.toByteArray(Charsets.ISO_8859_1)); body?.let { write(it) }; flush() }
                return read(s.getInputStream())
            } finally { stop.cancel(false) }
        }
    }

    override fun close() { watchdog.shutdownNow() }

    private fun read(i: InputStream): HttpAnswer {
        var status: Int
        var length: Long
        var chunked: Boolean
        var interim = 0
        // A 1xx answer ("continue", "processing") is not the answer (S-351): skip its head and read the next one.
        do {
            status = statusOf(line(i)); length = -1L; chunked = false
            while (true) {
                val h = line(i)
                if (h.isEmpty()) break
                val k = h.substringBefore(':').trim().lowercase()
                val v = h.substringAfter(':', "").trim()
                if (k == "content-length") length = v.toLongOrNull() ?: -1
                if (k == "transfer-encoding" && v.lowercase().contains("chunked")) chunked = true
            }
        } while (status in 100..199 && ++interim < 5)
        if (status in 100..199) throw java.io.IOException("only interim answers")
        val out = ByteArrayOutputStream()
        when {
            // A body cut short is no answer (S-351): the caller treats it as unclear, never as a refusal to retry.
            chunked -> while (out.size() < MAX_BODY) {
                val size = line(i).substringBefore(';').trim().toIntOrNull(16) ?: throw java.io.IOException("bad chunk")
                if (size == 0) break
                val room = (MAX_BODY - out.size()).toLong()
                if (copy(i, out, size.toLong()) < minOf(size.toLong(), room)) throw java.io.IOException("short body")
                line(i)
            }
            length >= 0 -> if (copy(i, out, length) < minOf(length, MAX_BODY.toLong())) throw java.io.IOException("short body")
            else -> copy(i, out, Long.MAX_VALUE)
        }
        return HttpAnswer(status, out.toString(Charsets.UTF_8))
    }

    /** Copies up to [n] bytes, never keeping more than [MAX_BODY]; returns how many it got before the stream ended. */
    private fun copy(i: InputStream, out: ByteArrayOutputStream, n: Long): Long {
        val buf = ByteArray(4096)
        var left = n
        while (left > 0 && out.size() < MAX_BODY) {
            val r = i.read(buf, 0, minOf(buf.size.toLong(), left, (MAX_BODY - out.size()).toLong()).toInt())
            if (r == -1) break
            out.write(buf, 0, r); left -= r
        }
        return n - left
    }

    private fun line(i: InputStream): String {
        val sb = StringBuilder()
        while (sb.length < 8192) {
            val c = i.read()
            if (c == -1 || c == '\n'.code) break
            if (c != '\r'.code) sb.append(c.toChar())
        }
        return sb.toString()
    }

    private fun statusOf(line: String): Int =
        Regex("^HTTP/1\\.[01] ([0-9]{3})( .*)?$").matchEntire(line)?.groupValues?.get(1)?.toInt() ?: throw java.io.IOException("bad answer")

    companion object {
        /** Partner answers are a message id and a status: 64 KB is far more than any needs. */
        const val MAX_BODY = 65_536
    }
}
