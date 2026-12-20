// Server sockets for SMPP, plain or TLS, bound to the configured address. Our own factory (rather than jSMPP's)
// so we choose the TLS versions and keystore, and can read the real port when the config asks for port 0.
package com.proveandlaunch.smsgateway.smpp

import org.jsmpp.session.connection.Connection
import org.jsmpp.session.connection.ServerConnection
import org.jsmpp.session.connection.ServerConnectionFactory
import org.jsmpp.session.connection.socket.SocketConnection
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.nio.file.Files
import java.nio.file.Path
import java.security.KeyStore
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLServerSocket

/** A PKCS#12 keystore holding the certificate and key. The password comes from the environment, never the repo. */
class TlsSettings(val keystore: Path, val password: String) {
    override fun toString() = "TlsSettings(keystore=$keystore)"
}

/** Opens the listening socket. Only TLS 1.2 and 1.3 are offered; older versions have known attacks. */
class GatewayServerSockets(private val host: String, private val tls: TlsSettings?, private val backlog: Int = 200) : ServerConnectionFactory {
    /** The socket after [listen], so the gateway can report its real port. */
    @Volatile var socket: ServerSocket? = null
        private set

    override fun listen(port: Int): ServerConnection = listen(port, 0, backlog)
    override fun listen(port: Int, timeout: Int): ServerConnection = listen(port, timeout, backlog)

    override fun listen(port: Int, timeout: Int, backlog: Int): ServerConnection {
        val addr = InetAddress.getByName(host)
        val s = if (tls == null) ServerSocket(port, backlog, addr) else {
            val ss = context(tls).serverSocketFactory.createServerSocket(port, backlog, addr) as SSLServerSocket
            ss.enabledProtocols = ss.supportedProtocols.filter { it == "TLSv1.3" || it == "TLSv1.2" }.toTypedArray()
            ss.needClientAuth = false
            ss
        }
        s.soTimeout = timeout
        socket = s
        return object : ServerConnection {
            override fun setSoTimeout(timeout: Int) { s.soTimeout = timeout }
            override fun getSoTimeout(): Int = s.soTimeout
            override fun accept(): Connection = SocketConnection(s.accept())
            override fun close() = s.close()
        }
    }

    private fun context(t: TlsSettings): SSLContext = serverSslContext(t)
}

/** The server's TLS context from its keystore, shared by the SMPP port and the HTTP API. */
fun serverSslContext(t: TlsSettings): SSLContext {
        val ks = KeyStore.getInstance("PKCS12")
        try {
            Files.newInputStream(t.keystore).use { ks.load(it, t.password.toCharArray()) }
        } catch (e: Exception) {
            throw IOException("Could not open the TLS keystore at ${t.keystore}", e)
        }
        val kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply { init(ks, t.password.toCharArray()) }
        return SSLContext.getInstance("TLS").apply { init(kmf.keyManagers, null, null) }
}
