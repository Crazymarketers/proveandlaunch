// Where an accepted message is saved and paid for. Saving and charging are one step: a message is never saved
// without its charge or charged without being saved (sms/design/money.md).
package com.proveandlaunch.smsgateway.accept

import com.proveandlaunch.smsgateway.MessageClass
import com.proveandlaunch.smsgateway.SmppAccount
import com.proveandlaunch.smsgateway.SmppStatus
import com.proveandlaunch.smsgateway.billing.Ledger
import com.proveandlaunch.smsgateway.billing.Money
import com.proveandlaunch.smsgateway.text.Network
import com.proveandlaunch.smsgateway.text.SmsMessage
import java.time.Instant

/** A message that passed every rule and is ready to be saved and charged. [ref] is the id the customer will get. */
data class Draft(
    val ref: String,
    val messageClass: MessageClass,
    val source: String,
    val destination: Long,
    val countryIso: String,
    val network: Network?,
    val message: SmsMessage,
    /** What the price book says; the store may charge a fresher price (Postgres prices each message itself). */
    val expectedCharge: Money,
    val releaseAt: Instant,
    val expiresAt: Instant,
    /** Held by a content rule for the super admin's review: saved as held and never sent until released (S-033). */
    val held: Boolean = false,
    /**
     * Matched a spam word (migration 0093): charged like any other message, then finished at once as undelivered, so
     * it is never sent. The database finishes it in the same transaction as the charge.
     */
    val stopped: Boolean = false,
    /** Whether the customer asked for a delivery report, kept with the message so a restart remembers it. */
    val wantsReceipt: Boolean = true,
    /** The customer's own reference (HTTP API), shown back to them with the message's status. */
    val customerRef: String? = null,
    /** The message's own webhook for its delivery report (HTTP API), instead of the business's default. */
    val reportUrl: String? = null,
)

/** Saved and charged, or refused with the SMPP status the client gets. */
sealed interface SaveResult {
    /** [dbId] is the database row (null in memory); [charged] is what was really taken. */
    /** [test]: a test key's message, checked and priced but not saved or charged. */
    /**
     * [skipped]: the number is on the platform's list of numbers that never receive texts ("unreachable") or blocked by
     * the super admin ("blocked"), and the business is checked against it (migration 0094). The database already saved
     * it as rejected, so it must never be queued; [charged] is what the business paid for it (nothing when the super
     * admin waived skipped texts for this business).
     */
    data class Saved(val dbId: Long?, val charged: Money, val test: Boolean = false, val skipped: String? = null) : SaveResult
    data class Refused(val status: Int, val reason: String) : SaveResult
}

/** Saves and charges an accepted message, all or nothing. */
fun interface MessageStore {
    fun save(account: SmppAccount, draft: Draft): SaveResult
}

/** Development and tests: charges an in-memory ledger and keeps nothing. */
class LedgerMessageStore(private val ledger: Ledger) : MessageStore {
    override fun save(account: SmppAccount, draft: Draft): SaveResult =
        if (account.test) SaveResult.Saved(null, draft.expectedCharge, test = true)
        else if (ledger.tryCharge(account.tenantId, draft.expectedCharge, draft.ref)) SaveResult.Saved(null, draft.expectedCharge)
        else SaveResult.Refused(SmppStatus.VENDOR_NO_CREDIT, "not enough credit")
}
