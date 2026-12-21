// Delivery reports that HTTP-only partners post to us. Partners rarely sign their reports, so each partner gets its
// own report address with a secret in it (an HMAC of the partner's id under SMS_PARTNER_KEY): only someone the super
// admin gave that address to can report, and only for that partner's messages. Reports are read with the partner's
// own profile, limited per partner (as SMPP reports, S-043), and go to the same receipt path as SMPP reports.
package com.proveandlaunch.smsgateway.partners

import com.proveandlaunch.smsgateway.PartnerReceipt
import com.proveandlaunch.smsgateway.ops.AuditSink
import java.security.MessageDigest
import java.util.Base64
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/** Makes and checks the secret in each HTTP partner's report address. The app makes the same one to show it. */
class PartnerReportTokens(partnerKey: ByteArray) {
    private val key = SecretKeySpec(partnerKey.copyOf().also { require(it.size == 32) { "the partner key must be 32 bytes" } }, "HmacSHA256")

    /** base64url (no padding) of HMAC-SHA256("sms-partner-report:<id>"). */
    fun token(partnerId: String): String = Base64.getUrlEncoder().withoutPadding().encodeToString(
        Mac.getInstance("HmacSHA256").apply { init(key) }.doFinal("sms-partner-report:$partnerId".toByteArray()))

    /** Compared in constant time. */
    fun valid(partnerId: String, token: String): Boolean =
        MessageDigest.isEqual(token(partnerId).toByteArray(), token.toByteArray())

    /** The full address to give the partner, under [base] (the gateway's public https address), or null without one. */
    fun url(base: String?, partnerId: String): String? = base?.trimEnd('/')?.let { "$it/v1/partner-reports/$partnerId/${token(partnerId)}" }
}

/** The answer to a partner's report post: an HTTP status and nothing else (a partner never learns our state). */
class PartnerReportIntake(
    private val pool: PartnerPool,
    private val tokens: PartnerReportTokens,
    private val onReceipt: (PartnerReceipt) -> Unit,
    private val audit: AuditSink,
) {
    /** Whether [token] is this partner's report secret and the partner is a live HTTP partner; nothing is read. */
    fun knows(partnerId: String, token: String): Boolean =
        pool.connection(partnerId) is HttpPartnerLink && tokens.valid(partnerId, token)

    /**
     * 404 for a wrong address (an unknown partner and a wrong secret look the same), 429 over the partner's limit,
     * 400 for a body we can't read, else 200 once every report in it is handed on. A report that couldn't be stored
     * makes the answer 503, so the partner sends it again.
     */
    fun accept(partnerId: String, token: String, contentType: String?, body: String): Int {
        val link = pool.connection(partnerId) as? HttpPartnerLink
        if (link == null || !tokens.valid(partnerId, token)) return 404
        val receipts = try { link.readReports(contentType, body) } catch (e: Exception) {
            audit.record("receipt.unreadable", mapOf("partner" to partnerId, "error" to e.javaClass.simpleName)); return 400
        }
        // One token per report, not per post (S-346): a post may carry many, but no more than the partner's burst.
        if (!link.reportBucket.tryTake(receipts.size.coerceIn(1, HttpPartnerLink.REPORT_BURST_MIN))) return 429
        return try { receipts.forEach(onReceipt); 200 } catch (e: Exception) {
            audit.record("receipt.not_stored", mapOf("partner" to partnerId, "error" to e.javaClass.simpleName)); 503
        }
    }
}
