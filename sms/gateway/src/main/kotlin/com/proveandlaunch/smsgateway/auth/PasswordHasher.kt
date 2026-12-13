// Argon2id password checks for SMPP logins, compatible with the hashes the TypeScript app writes, so the console
// can issue SMPP passwords and this server can check them without sharing any secret.
package com.proveandlaunch.smsgateway.auth

import org.bouncycastle.crypto.generators.Argon2BytesGenerator
import org.bouncycastle.crypto.params.Argon2Parameters
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit

/**
 * Hashes and checks passwords as PHC strings: `$argon2id$v=19$m=19456,t=2,p=1$salt$hash` (unpadded base64), the
 * format of modules/identity/passwords.ts. Parameters are the OWASP minimum (19 MiB, 2 passes, 1 lane).
 */
object PasswordHasher {
    private const val M = 19456
    private const val T = 2
    private const val P = 1
    private val random = SecureRandom()
    private val enc = Base64.getEncoder().withoutPadding()
    private val dec = Base64.getDecoder()

    /**
     * Each check uses 19 MiB. A flood of bind attempts must not exhaust memory on a small server, so only two
     * checks run at once (a fixed number, not one per CPU, so the heap budget holds on any machine; finding S-019).
     * A check that can't start within two seconds fails, so a flood can't hold connections open waiting (S-018).
     */
    private val slots = Semaphore(2)

    /** A real hash of a random password, checked when the login doesn't exist so the answer takes the same time. */
    private val dummy: String by lazy { hash(ByteArray(12).also(random::nextBytes).toString(Charsets.ISO_8859_1)) }

    /** Hashes a new password with a fresh 16-byte salt. */
    fun hash(password: String): String {
        val salt = ByteArray(16).also(random::nextBytes)
        val tag = derive(password, salt, M, T, P, 32)
        return "\$argon2id\$v=19\$m=$M,t=$T,p=$P\$${enc.encodeToString(salt)}\$${enc.encodeToString(tag)}"
    }

    /** Constant-time check. Any malformed or out-of-range hash is false, never an exception. */
    fun verify(stored: String, password: String): Boolean {
        val parts = stored.split('$')
        if (parts.size != 6 || parts[0] != "" || parts[1] != "argon2id" || parts[2] != "v=19") return false
        val pm = Regex("""^m=(\d{1,7}),t=(\d{1,2}),p=(\d)$""").matchEntire(parts[3]) ?: return false
        val (m, t, p) = pm.destructured.toList().map(String::toInt)
        // Same bounds as the app: a tampered row must not make the server allocate gigabytes.
        if (p !in 1..4 || t !in 1..10 || m < 8 * p || m > 65536) return false
        if (!parts[4].matches(B64) || !parts[5].matches(B64)) return false
        val salt = try { dec.decode(parts[4]) } catch (e: IllegalArgumentException) { return false }
        val want = try { dec.decode(parts[5]) } catch (e: IllegalArgumentException) { return false }
        if (salt.size < 8 || want.size !in 16..64) return false
        // derive throws IllegalArgumentException when no slot frees up in time: that is a failed check, not a crash.
        return try { MessageDigest.isEqual(derive(password, salt, m, t, p, want.size), want) } catch (e: IllegalArgumentException) { false }
    }

    /** Spends the same work as a real check and always fails; used for unknown logins and locked addresses. */
    fun verifyDummy(password: String): Boolean {
        verify(dummy, password)
        return false
    }

    private val B64 = Regex("^[A-Za-z0-9+/]+$")

    private fun derive(password: String, salt: ByteArray, m: Int, t: Int, p: Int, len: Int): ByteArray {
        val params = Argon2Parameters.Builder(Argon2Parameters.ARGON2_id)
            .withVersion(Argon2Parameters.ARGON2_VERSION_13)
            .withMemoryAsKB(m).withIterations(t).withParallelism(p).withSalt(salt).build()
        val out = ByteArray(len)
        if (!slots.tryAcquire(2, TimeUnit.SECONDS)) throw IllegalArgumentException("busy")
        try {
            Argon2BytesGenerator().apply { init(params) }.generateBytes(password.toByteArray(Charsets.UTF_8), out)
        } finally {
            slots.release()
        }
        return out
    }
}
