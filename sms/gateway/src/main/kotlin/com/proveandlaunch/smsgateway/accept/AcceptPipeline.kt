// Every rule a message passes before we accept it. Acceptance is when we charge, so every refusal happens here.
package com.proveandlaunch.smsgateway.accept

import com.proveandlaunch.smsgateway.MessageClass
import com.proveandlaunch.smsgateway.SmppAccount
import com.proveandlaunch.smsgateway.SmppStatus
import com.proveandlaunch.smsgateway.billing.Ledger
import com.proveandlaunch.smsgateway.billing.Money
import com.proveandlaunch.smsgateway.billing.PriceBook
import com.proveandlaunch.smsgateway.policy.ContentFilter
import com.proveandlaunch.smsgateway.policy.DndRegistry
import com.proveandlaunch.smsgateway.policy.BlockedCountries
import com.proveandlaunch.smsgateway.policy.PromoHours
import com.proveandlaunch.smsgateway.policy.RuleLevel
import com.proveandlaunch.smsgateway.policy.SenderName
import com.proveandlaunch.smsgateway.queue.LaneQueue
import com.proveandlaunch.smsgateway.queue.QueuedMessage
import com.proveandlaunch.smsgateway.text.Countries
import com.proveandlaunch.smsgateway.text.Msisdn
import com.proveandlaunch.smsgateway.text.NigeriaNetworks
import com.proveandlaunch.smsgateway.text.SmsMessage
import java.security.SecureRandom
import java.time.Clock
import java.time.Instant

/** One message as a client submitted it, before any checks. Same shape for SMPP and the HTTP API. */
data class SubmitRequest(
    val source: String,
    val destination: String,
    val serviceType: String,
    val message: SmsMessage,
    val wantsReceipt: Boolean,
    /** Send no earlier than this (HTTP send_at). Promotions still wait for promo hours. At most 30 days ahead. */
    val sendAt: Instant? = null,
    /** How long it may wait once released before it expires; shorter than the class's own limit only. */
    val validity: java.time.Duration? = null,
    /** The customer's own reference for the message (HTTP reference), at most 64 characters. */
    val customerRef: String? = null,
    /** Where this message's delivery report goes (HTTP report_url), checked by WebhookUrl before it gets here. */
    val reportUrl: String? = null,
    /**
     * A fixed message id (16 hex digits) instead of a random one. The campaign feeder derives it from the campaign
     * and the number's place in the list, so taking the same number again after a restart is the same message:
     * the database refuses it as a duplicate and hands back the first, never charging or sending twice.
     */
    val ref: String? = null,
    /**
     * The super admin already reviewed this text and sender (a campaign released after a hold, finding S-069), so a
     * HOLD rule doesn't hold it again. BLOCK rules still refuse it.
     */
    val reviewed: Boolean = false,
)

/** Accepted (charged and queued) or refused with an SMPP status the client understands. */
sealed interface AcceptResult {
    /**
     * [test]: a test key's message, which passed every check but was neither saved, charged nor sent. [skipped]: why it
     * will never be sent ("unreachable" or "blocked", migration 0094); its receipt says rejected.
     */
    data class Accepted(val messageId: String, val charged: Money, val releaseAt: Instant, val held: Boolean, val test: Boolean = false,
                        val skipped: String? = null) : AcceptResult
    data class Rejected(val status: Int, val reason: String) : AcceptResult
}

/**
 * The acceptance rules, in order: class, sender ID, length, number and country, price, content, DND, queue room,
 * then the charge. Checks that cost nothing run first; the charge runs last so nothing refused is ever paid for.
 */
class AcceptPipeline(
    private val prices: PriceBook,
    private val store: MessageStore,
    private val dnd: DndRegistry,
    private val filter: ContentFilter,
    private val queue: LaneQueue,
    private val clock: Clock,
    private val promoHours: PromoHours = PromoHours(),
    private val maxParts: Int = 10,
    private val defaultCountry: String = "234",
    /** Runs after the charge and before the message can be sent, so a delivery report can never race ahead of it. */
    private val onAccepted: (QueuedMessage) -> Unit = {},
    /**
     * Runs for a message the database skipped (a number that never receives texts): it is never queued, so this is
     * where its customer is told, after the submit answer (the gateway delays the receipt so it never arrives first).
     */
    private val onSkipped: (QueuedMessage, String) -> Unit = { _, _ -> },
    /** Countries the super admin doesn't send to (migration 0108): refused before anything is charged. */
    private val blocked: BlockedCountries = BlockedCountries(),
) {
    /** The in-memory form used by development mode and tests: charges [ledger] and saves nothing. */
    constructor(
        prices: PriceBook, ledger: Ledger, dnd: DndRegistry, filter: ContentFilter, queue: LaneQueue, clock: Clock,
        promoHours: PromoHours = PromoHours(), maxParts: Int = 10, defaultCountry: String = "234", onAccepted: (QueuedMessage) -> Unit = {},
    ) : this(prices, LedgerMessageStore(ledger), dnd, filter, queue, clock, promoHours, maxParts, defaultCountry, onAccepted)

    private val random = SecureRandom()
    private val parts = PartTracker()

    /**
     * The content and sender rules for one text from one sender, checked once for a whole campaign before its first
     * number (finding S-069), so a held text pauses the campaign for review instead of charging and holding every
     * number one by one. Returns BLOCK, HOLD or null when neither applies.
     */
    fun reviewText(source: String, text: String, cls: MessageClass): RuleLevel? {
        val levels = listOf(filter.check(text, cls).level, filter.checkSender(source.trim(), cls).level)
        return when { RuleLevel.BLOCK in levels -> RuleLevel.BLOCK; RuleLevel.HOLD in levels -> RuleLevel.HOLD; else -> null }
    }

    fun accept(account: SmppAccount, req: SubmitRequest): AcceptResult {
        val cls = MessageClass.fromServiceType(req.serviceType, account.defaultClass)
        if (cls == null || cls !in account.classes) return reject(SmppStatus.ESME_RINVSERTYP, "message class not allowed")

        // Any well-formed sender name (owner, 22 Dec 2026, 0124); another business's protected name, a look-alike or a
        // generic name is refused by the database when the message is saved (messaging.sender_ok).
        if (!SenderName.valid(req.source.trim())) return reject(SmppStatus.ESME_RINVSRCADR, "sender ID not allowed")
        // The super admin's sender rules apply to every name (finding S-040).
        val senderRule = filter.checkSender(req.source.trim(), cls)
        if (senderRule.level == RuleLevel.BLOCK) return reject(SmppStatus.VENDOR_BLOCKED_CONTENT, "blocked sender name")

        if (req.message.text.isEmpty()) return reject(SmppStatus.ESME_RINVMSGLEN, "empty message")
        if (req.message.parts > maxParts) return reject(SmppStatus.ESME_RINVMSGLEN, "more than $maxParts parts")
        // A message the client split itself is still limited to the same number of parts.
        if ((req.message.concat?.total ?: 0) > maxParts) return reject(SmppStatus.ESME_RINVMSGLEN, "more than $maxParts parts")

        val msisdn = Msisdn.normalise(req.destination, defaultCountry) ?: return reject(SmppStatus.ESME_RINVDSTADR, "not a phone number")
        val country = Countries.of(msisdn) ?: return reject(SmppStatus.ESME_RINVDSTADR, "unknown country")
        if (account.countries != null && country.iso !in account.countries) return reject(SmppStatus.ESME_RINVDSTADR, "country not allowed for this login")
        if (blocked.isBlocked(country.iso)) return reject(SmppStatus.ESME_RINVDSTADR, "we don't send to this country")
        val network = if (country.iso == "NG") NigeriaNetworks.of(msisdn) else null
        val price = prices.pricePerPart(account.tenantId, country.iso, network, cls, account.currency)
            ?: return reject(SmppStatus.ESME_RINVDSTADR, "no price for this destination")

        // Parts the client split itself are checked together with the parts already seen, so a blocked word cut
        // in two still matches (finding S-016). Earlier parts were already accepted; this stops the rest.
        val textToCheck = req.message.concat?.let { parts.textWith(account.id, msisdn, it, req.message.text, clock.instant()) } ?: req.message.text
        val content = filter.check(textToCheck, cls)
        if (content.level == RuleLevel.BLOCK) return reject(SmppStatus.VENDOR_BLOCKED_CONTENT, "blocked content")

        // DND blocks promotions only; bank alerts and other transactional messages still reach DND numbers.
        if (cls == MessageClass.MARKETING && dnd.isDnd(msisdn)) return reject(SmppStatus.VENDOR_DND, "number is on DND")

        if (!queue.tryReserve(account.id, account.maxQueued)) return reject(SmppStatus.ESME_RMSGQFUL, "queue full")

        val id = req.ref?.takeIf { REF.matches(it) } ?: newMessageId()
        val now = clock.instant()
        val wanted = req.sendAt?.takeIf { it.isAfter(now) } ?: now
        if (wanted.isAfter(now.plus(java.time.Duration.ofDays(30)))) { queue.unreserve(account.id); return reject(SmppStatus.ESME_RINVSCHED, "send time more than 30 days ahead") }
        val releaseAt = if (cls == MessageClass.MARKETING) promoHours.releaseAt(wanted, country.iso) else wanted
        // The customer may ask for a shorter life, never a longer one than the class allows.
        val life = req.validity?.takeIf { !it.isNegative && !it.isZero && it < validity(cls) } ?: validity(cls)
        // A spam word (the super admin's list, migration 0093): accepted and charged, never sent. It wins over a hold,
        // since there is nothing left to review, and a review of the campaign doesn't lift it.
        val stopped = content.level == RuleLevel.SPAM || senderRule.level == RuleLevel.SPAM
        val held = !stopped && !req.reviewed && (content.level == RuleLevel.HOLD || senderRule.level == RuleLevel.HOLD)
        val draft = Draft(id, cls, req.source.trim(), msisdn, country.iso, network, req.message,
            Money(Math.multiplyExact(price, req.message.parts.toLong()), account.currency), releaseAt, releaseAt.plus(life),
            held = held, stopped = stopped, wantsReceipt = req.wantsReceipt, customerRef = req.customerRef, reportUrl = req.reportUrl)
        val saved = try { store.save(account, draft) } catch (e: Exception) {
            // The database is down or slow: a temporary refusal the client retries, and nothing was charged.
            queue.unreserve(account.id)
            return reject(SmppStatus.ESME_RSYSERR, "store unavailable")
        }
        if (saved is SaveResult.Refused) {
            queue.unreserve(account.id)
            return reject(saved.status, saved.reason)
        }
        saved as SaveResult.Saved
        if (saved.test) {
            // A test key: checked and priced, but nothing is kept or sent.
            queue.unreserve(account.id)
            return AcceptResult.Accepted(id, saved.charged, releaseAt, held = false, test = true, skipped = saved.skipped)
        }

        // A stopped message goes through the queue only so its delivery report follows the submit answer; it is due at
        // once, whatever its send time, because it will never be sent.
        val queued = QueuedMessage(id, account.id, account.tenantId, cls, draft.source, msisdn, country.iso, network, req.message, saved.charged,
            now, if (stopped) now else releaseAt, req.wantsReceipt, dbId = saved.dbId, expiresAt = draft.expiresAt, stopped = stopped)
        if (saved.skipped != null) {
            // Saved as rejected in the same transaction that charged it: nothing goes in the queue, and no gateway can
            // claim it (gw_claim takes only queued or scheduled), so it never reaches a partner.
            queue.unreserve(account.id)
            onSkipped(queued, saved.skipped)
            return AcceptResult.Accepted(id, saved.charged, releaseAt, held = false, skipped = saved.skipped)
        }
        if (held && saved.dbId != null) {
            // Saved as held in the database: it stays there until the super admin releases it, and the gateway's sweep
            // then sends it. Nothing in memory, so a restart can't send it unreviewed (finding S-033).
            queue.unreserve(account.id)
            return AcceptResult.Accepted(id, saved.charged, releaseAt, held = true)
        }
        onAccepted(queued)
        queue.add(queued, hold = held)
        return AcceptResult.Accepted(id, saved.charged, releaseAt, held)
    }

    /**
     * How long a message may wait before it expires unsent (sms/design/queuing.md): codes are useless after
     * 10 minutes; alerts and promotions get a day. The database refuses anything over 72 hours.
     */
    private fun validity(cls: MessageClass): java.time.Duration = when (cls) {
        MessageClass.OTP -> java.time.Duration.ofMinutes(10)
        else -> java.time.Duration.ofHours(24)
    }

    /**
     * 64 random bits as 16 hex characters. Random rather than a counter so ids can't be guessed to query or
     * cancel someone else's message, and short enough for every SMPP client (message_id is at most 64 characters).
     */
    private fun newMessageId(): String = "%016x".format(random.nextLong())

    private fun reject(status: Int, reason: String) = AcceptResult.Rejected(status, reason)

    private companion object {
        /** The database's own rule for a message id (messages.ref). */
        val REF = Regex("^[0-9a-f]{16}$")
    }
}
