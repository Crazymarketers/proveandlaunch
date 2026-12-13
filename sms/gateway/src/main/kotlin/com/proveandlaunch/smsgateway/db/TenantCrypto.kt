// Encrypts message texts exactly as the app does (shared/security/crypto.ts encryptForTenant), so the app can show a
// business its own texts and the gateway can read them back after a restart. Each business has its own key.
package com.proveandlaunch.smsgateway.db

import org.bouncycastle.crypto.digests.SHA256Digest
import org.bouncycastle.crypto.generators.HKDFBytesGenerator
import org.bouncycastle.crypto.params.HKDFParameters
import java.security.SecureRandom
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * AES-256-GCM with a key per business derived by HKDF-SHA256 from the master key (RECORDINGS_ENCRYPTION_KEY in the
 * app; SMSGW_TEXT_KEY here, the same value). Output `v1.<iv>.<ciphertext>.<tag>`, base64url without padding. The
 * additional data `<tenant>:sms:<ref>` binds a text to its message, so a ciphertext copied to another row won't open.
 */
class TenantCrypto(master: ByteArray) {
    private val master = master.copyOf()
    private val keys = ConcurrentHashMap<String, SecretKeySpec>()
    private val random = SecureRandom()
    private val enc = Base64.getUrlEncoder().withoutPadding()
    private val dec = Base64.getUrlDecoder()

    init { require(master.size == 32) { "the text key must be 32 bytes" } }

    private fun key(tenantId: String) = keys.getOrPut(tenantId) {
        val out = ByteArray(32)
        HKDFBytesGenerator(SHA256Digest()).apply {
            init(HKDFParameters(master, "proveandlaunch-recordings-v1".toByteArray(), "tenant:$tenantId".toByteArray()))
        }.generateBytes(out, 0, 32)
        SecretKeySpec(out, "AES")
    }

    /** Encrypts one message's text for its business. */
    fun encrypt(tenantId: String, ref: String, text: String): String {
        val iv = ByteArray(12).also(random::nextBytes)
        val c = Cipher.getInstance("AES/GCM/NoPadding").apply {
            init(Cipher.ENCRYPT_MODE, key(tenantId), GCMParameterSpec(128, iv))
            updateAAD("$tenantId:sms:$ref".toByteArray())
        }
        val out = c.doFinal(text.toByteArray(Charsets.UTF_8))
        val ct = out.copyOfRange(0, out.size - 16)
        val tag = out.copyOfRange(out.size - 16, out.size)
        return listOf("v1", enc.encodeToString(iv), enc.encodeToString(ct), enc.encodeToString(tag)).joinToString(".")
    }

    /** Opens a text made by [encrypt] or by the app. Throws on tampering, a wrong business or a wrong message. */
    fun decrypt(tenantId: String, ref: String, value: String): String {
        val p = value.split('.')
        require(p.size == 4 && p[0] == "v1") { "unrecognised text format" }
        val c = Cipher.getInstance("AES/GCM/NoPadding").apply {
            init(Cipher.DECRYPT_MODE, key(tenantId), GCMParameterSpec(128, dec.decode(p[1])))
            updateAAD("$tenantId:sms:$ref".toByteArray())
        }
        return String(c.doFinal(dec.decode(p[2]) + dec.decode(p[3])), Charsets.UTF_8)
    }
}
