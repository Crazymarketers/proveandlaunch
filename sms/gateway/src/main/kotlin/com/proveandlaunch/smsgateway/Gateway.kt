// Wires the gateway together: the SMPP listener, the acceptance rules, the send loop and delivery reports.
package com.proveandlaunch.smsgateway

import com.proveandlaunch.smsgateway.accept.AcceptPipeline
import com.proveandlaunch.smsgateway.auth.BindGuard
import com.proveandlaunch.smsgateway.auth.BindRegistry
import com.proveandlaunch.smsgateway.billing.Ledger
import com.proveandlaunch.smsgateway.billing.PriceBook
import com.proveandlaunch.smsgateway.ops.AuditSink
import com.proveandlaunch.smsgateway.policy.ContentFilter
import com.proveandlaunch.smsgateway.policy.DndRegistry
import com.proveandlaunch.smsgateway.queue.LaneQueue
import com.proveandlaunch.smsgateway.smpp.GatewayServerSockets
import com.proveandlaunch.smsgateway.smpp.ReportDispatcher
import com.proveandlaunch.smsgateway.smpp.SmppFrontDoor
import java.time.Clock
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * A running gateway. Connection work runs on ordinary (platform) threads, not Java 21 virtual threads: jSMPP holds
 * `synchronized` locks while it blocks on sockets, which pins virtual threads to their few carrier threads and can
 * stall every connection at once. Connections are capped (GatewayConfig.maxConnections), so the thread count is too.
 */
class Gateway private constructor(
    private val front: SmppFrontDoor,
    private val sendLoop: Thread,
    private val sweeper: Thread?,
    private val workers: java.util.concurrent.ExecutorService,
    val binds: BindRegistry,
    val reports: ReportDispatcher,
    val queue: LaneQueue,
    private val intake: ReceiptIntake,
    /** Sends the rejected receipt of a skipped message a moment after its submit answer (see [SKIPPED_RECEIPT_DELAY_MS]). */
    private val later: java.util.concurrent.ScheduledExecutorService,
    /** The one acceptance path, shared with the HTTP API so every door runs the same checks (build-quality rule 2). */
    val pipeline: AcceptPipeline,
) : AutoCloseable {
    /** A partner's delivery report. Called by partner links on their own threads; returns at once. */
    fun receipt(r: PartnerReceipt) {
        // A report for one of our own test texts (partners/Prober.kt) is never a business's message: it stops here.
        if (probeReports?.invoke(r) == true) return
        intake.accept(r)
    }

    /** Set once at start-up when test texts are on (Main): claims the reports for test texts still in memory. */
    @Volatile var probeReports: ((PartnerReceipt) -> Boolean)? = null

    /** Set with [probeReports]: a report no business message matched goes here, in case it is a test text's (S-383). */
    var probeUnmatched: ((PartnerReceipt) -> Unit)?
        get() = intake.unmatched
        set(v) { intake.unmatched = v }

    /**
     * Forgets the in-memory link from a partner's reference to its message, for a message taken for its re-send: that
     * partner's late report then goes to the database (gw_report), which counts only its "delivered" and never
     * replaces a final answer, instead of settling the message here (finding S-107).
     */
    fun forgetInFlight(partnerId: String, partnerRef: String) { intake.forget(partnerId, partnerRef) }

    @Volatile private var running = true

    /** The port actually listened on (differs from the config when it asked for port 0). */
    val port: Int get() = front.port

    override fun close() {
        running = false
        sendLoop.interrupt()
        sweeper?.interrupt()
        front.close()
        intake.close()
        later.shutdownNow()
        workers.shutdownNow()
        workers.awaitTermination(5, TimeUnit.SECONDS)
    }

    companion object {
        /**
         * How long a skipped message's receipt waits. The receipt is ready the moment the database answers, before the
         * SMPP front door has written its submit_sm_resp; a receipt for a message id the client hasn't been given yet
         * is dropped by many clients, so it goes a second later.
         */
        const val SKIPPED_RECEIPT_DELAY_MS = 1_000L
        /** The error code for a message whose country was blocked after it was accepted (S-356, gw_error_meaning). */
        const val COUNTRY_BLOCKED = "country_blocked"

        /** The network error code in a skipped message's receipt ("err:001", unknown subscriber, as most networks use it). */
        const val SKIPPED_RECEIPT_ERROR = 1

        fun start(
            config: GatewayConfig,
            accounts: AccountStore,
            prices: PriceBook,
            ledger: Ledger,
            dnd: DndRegistry,
            filter: ContentFilter,
            sender: MessageSender,
            audit: AuditSink,
            clock: Clock,
            /** Production: saves and charges in Postgres. Null = charge [ledger] in memory (development and tests). */
            store: com.proveandlaunch.smsgateway.accept.MessageStore? = null,
            /** Production: records each message's progress. Null = record nothing. */
            status: StatusSink? = null,
            /** Production: the database side of sending (claims, restart recovery, the sweep). Null in development. */
            durable: Durable? = null,
            /** Promotion hours per country (migration 0108); database mode reloads them every minute. */
            promoHours: com.proveandlaunch.smsgateway.policy.PromoHours = com.proveandlaunch.smsgateway.policy.PromoHours(),
            /** Countries we don't send to (migration 0108); database mode reloads them every minute. */
            blocked: com.proveandlaunch.smsgateway.policy.BlockedCountries = com.proveandlaunch.smsgateway.policy.BlockedCountries(),
        ): Gateway {
            val workers = Executors.newCachedThreadPool(Thread.ofPlatform().name("smsgw-worker-", 0).daemon(true).factory())
            val queue = LaneQueue(config.maxQueuedTotal)
            val binds = BindRegistry()
            val reports = ReportDispatcher(audit, clock, workers, config.maxPendingReports)
            // Database rows this gateway already has in memory (queued or being sent), so the sweep never adds one twice.
            val known = ConcurrentHashMap.newKeySet<Long>()
            // Messages with a partner, waiting for its report, by the partner's id for them.
            val inFlight = InFlightRefs(config.maxInFlight)
            val track: (com.proveandlaunch.smsgateway.queue.QueuedMessage) -> Unit = { m ->
                m.dbId?.let(known::add)
                if (m.wantsReceipt) reports.track(m.messageId, m.accountId, m.source, m.destination, m.acceptedAt, m.message.parts)
            }
            // Adds a message found in the database (restart or sweep); false when the queue is full, so the rest wait.
            // These messages were accepted earlier (a held text the super admin released, a save whose answer was lost, or
            // a restart), so they are checked again against today's spam and blocked words: a word added since then
            // still stops them (finding S-228). A match is finished as undelivered, like a spam word at acceptance.
            val enqueue: (com.proveandlaunch.smsgateway.queue.QueuedMessage) -> Boolean = { m ->
                if (queue.tryReserve(m.accountId, Int.MAX_VALUE)) {
                    val levels = listOf(filter.check(m.message.text, m.messageClass).level, filter.checkSender(m.source, m.messageClass).level)
                    val stop = com.proveandlaunch.smsgateway.policy.RuleLevel.SPAM in levels || com.proveandlaunch.smsgateway.policy.RuleLevel.BLOCK in levels
                    if (stop) m.dbId?.let { status?.record(it, "failed", "1026") }
                    track(m)
                    queue.add(if (stop) m.copy(stopped = true, releaseAt = clock.instant()) else m, hold = false)
                    true
                } else false
            }
            val later = java.util.concurrent.ScheduledThreadPoolExecutor(1, Thread.ofPlatform().name("smsgw-skipped-", 0).daemon(true).factory())
            // A skipped number (migration 0094): never queued, so its customer gets a rejected receipt from here. The
            // database already fired the HTTP webhook; this is for SMPP logins that asked for a receipt.
            val onSkipped: (com.proveandlaunch.smsgateway.queue.QueuedMessage, String) -> Unit = { m, _ ->
                if (m.wantsReceipt) {
                    reports.track(m.messageId, m.accountId, m.source, m.destination, m.acceptedAt, m.message.parts)
                    try {
                        later.schedule({ reports.report(m.messageId, ReportState.REJECTD, SKIPPED_RECEIPT_ERROR) }, SKIPPED_RECEIPT_DELAY_MS, TimeUnit.MILLISECONDS)
                    } catch (e: java.util.concurrent.RejectedExecutionException) { /* shutting down: the status is in the database */ }
                }
            }
            val pipeline = AcceptPipeline(prices, store ?: com.proveandlaunch.smsgateway.accept.LedgerMessageStore(ledger), dnd, filter, queue, clock,
                promoHours = promoHours, maxParts = config.maxParts, defaultCountry = config.defaultCountry, onAccepted = track, onSkipped = onSkipped,
                blocked = blocked)
            // Messages accepted before a restart go back in the queue before any new traffic.
            durable?.scan(null, known::contains, enqueue)
            val front = SmppFrontDoor(
                config, GatewayServerSockets(config.host, config.tls), accounts, pipeline, reports, binds,
                BindGuard(config.maxFailures, config.lockout, clock), audit, clock, workers,
            )
            lateinit var gw: Gateway
            // One loop takes due messages in lane order; each send runs on its own worker so a slow route never
            // holds up the others.
            val loop = Thread.ofPlatform().daemon(true).name("smsgw-send-loop").unstarted {
                while (gw.running) {
                    val msg = queue.poll(clock.instant())
                    if (msg == null) {
                        try { Thread.sleep(20) } catch (e: InterruptedException) { return@unstarted }
                        continue
                    }
                    val id = msg.dbId
                    // A spam word (migration 0093): charged, already finished as undelivered in the database, and never
                    // handed to a partner. Only the customer's delivery report goes out.
                    if (msg.stopped) {
                        id?.let(known::remove)
                        reports.report(msg.messageId, ReportState.UNDELIV, SmppStatus.VENDOR_BLOCKED_CONTENT)
                        continue
                    }
                    // Past its expiry: never sent (it was charged at acceptance; refunds are manual, sms/design/money.md).
                    val expires = msg.expiresAt
                    if (expires != null && !clock.instant().isBefore(expires)) {
                        id?.let { status?.record(it, "expired", null); known.remove(it) }
                        reports.report(msg.messageId, ReportState.EXPIRED, 0)
                        continue
                    }
                    // Checked again just before sending (S-356): a country blocked after this message was accepted, a
                    // restart scan or a held message released later. Never handed to a partner; it was charged at
                    // acceptance and refunds are manual (owner's rule, sms/design/money.md).
                    if (blocked.isBlocked(msg.countryIso)) {
                        id?.let { status?.record(it, "rejected", COUNTRY_BLOCKED); known.remove(it) }
                        reports.report(msg.messageId, ReportState.REJECTD, SmppStatus.ESME_RINVDSTADR)
                        continue
                    }
                    // Marketing outside its country's hours (a retry after a partner was down, a restart, a release or
                    // hours changed since acceptance): back in the queue until the next opening time (S-356).
                    if (msg.messageClass == MessageClass.MARKETING) {
                        val now = clock.instant()
                        val opens = promoHours.releaseAt(now, msg.countryIso)
                        if (opens.isAfter(now)) {
                            if (queue.tryReserve(msg.accountId, Int.MAX_VALUE)) queue.add(msg.copy(releaseAt = opens), hold = false)
                            else id?.let(known::remove) // queue full: the sweep brings it back
                            continue
                        }
                    }
                    // No partner for it is up: wait (still queued in the database, nothing claimed) and look again in
                    // ten seconds, rather than fail a message the customer has paid for.
                    if (!sender.ready(msg)) {
                        if (queue.tryReserve(msg.accountId, Int.MAX_VALUE)) queue.add(msg.copy(releaseAt = clock.instant().plusSeconds(10)), hold = false)
                        else id?.let(known::remove) // queue full: the sweep brings it back
                        continue
                    }
                    workers.execute {
                        // Claimed in the database before it leaves (finding S-032): if another gateway, a cancel or an
                        // earlier run got there first, it is not sent. If the database can't answer, it stays queued
                        // there and the sweep tries again later.
                        if (id != null && durable != null) {
                            val claimed = try { durable.claim(id) } catch (e: Exception) {
                                audit.record("send.claim_failed", mapOf("message" to msg.messageId, "error" to e.javaClass.simpleName))
                                known.remove(id)
                                return@execute
                            }
                            if (!claimed) { known.remove(id); return@execute }
                        }
                        val outcome = try { sender.send(msg) } catch (e: Exception) {
                            // We can't tell whether it left (for example a shutdown mid-send), so it is unknown, never
                            // failed and never resent (finding S-036).
                            audit.record("send.failed", mapOf("account" to msg.accountId, "error" to e.javaClass.simpleName))
                            SendOutcome(ReportState.UNKNOWN, 0)
                        }
                        if (outcome.submitted) {
                            // With a partner now: its delivery report settles the message (receipt() below).
                            inFlight.put(outcome.partnerId!!, outcome.partnerRef!!, InFlight(msg.messageId, id))
                            id?.let { status?.recordSubmitted(it, outcome.partnerId, outcome.partnerRef, outcome.cost, outcome.costCurrency); known.remove(it) }
                        } else {
                            // Partly sent: which partner and what it cost us are recorded before the final status.
                            if (outcome.partnerId != null && outcome.partnerRefSent != null)
                                id?.let { status?.recordSubmitted(it, outcome.partnerId, outcome.partnerRefSent, outcome.cost, outcome.costCurrency) }
                            id?.let { status?.record(it, outcome.state.statusWord(), outcome.error.takeIf { e -> e != 0 }?.toString()); known.remove(it) }
                            reports.report(msg.messageId, outcome.state, outcome.error)
                        }
                    }
                }
            }
            // The sweep: every 30 seconds, picks up messages the super admin released, and any saved message whose
            // answer was lost (finding S-031). Only rows older than a minute, so a save in progress is never doubled.
            val sweeper = durable?.let { d ->
                Thread.ofPlatform().daemon(true).name("smsgw-sweep").unstarted {
                    while (gw.running) {
                        try { Thread.sleep(config.sweepEveryMs) } catch (e: InterruptedException) { return@unstarted }
                        try { d.scan(clock.instant().minusSeconds(60), known::contains, enqueue) } catch (e: Exception) {
                            audit.record("sweep.failed", mapOf("error" to e.javaClass.simpleName))
                        }
                    }
                }
            }
            gw = Gateway(front, loop, sweeper, workers, binds, reports, queue, ReceiptIntake(inFlight, status, reports, durable, audit), later, pipeline)
            front.start()
            loop.start()
            sweeper?.start()
            audit.record("gateway.started", mapOf("port" to front.port, "tls" to (config.tls != null)))
            return gw
        }
    }
}

/** What the gateway remembers about a message it handed to a partner. */
internal data class InFlight(val messageId: String, val dbId: Long?)

/**
 * Messages with partners, by partner + the partner's id in our stored form (PartnerIds). Bounded: past [max] the
 * oldest are forgotten, and their reports are settled through the database instead (the same path as after a
 * restart). Lookups are exact: a report never matches a message by guessing at another form of its id (S-042).
 */
internal class InFlightRefs(private val max: Int) {
    private val map = object : LinkedHashMap<String, InFlight>() {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, InFlight>?) = size > max
    }

    @Synchronized fun put(partnerId: String, ref: String, v: InFlight) { map["$partnerId|$ref"] = v }

    @Synchronized fun take(partnerId: String, ref: String): InFlight? = map.remove("$partnerId|$ref")
}

/**
 * Settles partner reports. A report for a message still in memory is recorded in order with its submit (the status
 * writer is first in, first out, so "submitted" is always written before "delivered"). A report the gateway doesn't
 * hold goes to the database (gw_report), which answers only when the report moved the message on, with what is
 * needed to pass it to the customer after a restart; a duplicate or contradicting report therefore never reaches the
 * customer (finding S-048). A report that arrives before its submit's answer is looked up again after 1 s and 4 s, on
 * a small timer rather than a sleeping thread each, and at most [maxPending] wait at once: past that a report goes
 * straight to the database check, so a flood of unknown ids can't exhaust threads (finding S-043).
 */
internal class ReceiptIntake(
    private val inFlight: InFlightRefs,
    private val status: StatusSink?,
    private val reports: com.proveandlaunch.smsgateway.smpp.ReportDispatcher,
    private val durable: Durable?,
    private val audit: AuditSink,
    private val maxPending: Int = 20_000,
) : AutoCloseable {
    /** Where a report no business message matched goes next (Gateway.probeUnmatched); null when test texts are off. */
    @Volatile var unmatched: ((PartnerReceipt) -> Unit)? = null
    private val timer = java.util.concurrent.ScheduledThreadPoolExecutor(2, Thread.ofPlatform().name("smsgw-receipts-", 0).daemon(true).factory())
    private val pending = java.util.concurrent.atomic.AtomicInteger()

    fun accept(r: PartnerReceipt) {
        if (settle(r)) return
        if (pending.incrementAndGet() > maxPending) {
            pending.decrementAndGet()
            audit.record("receipt.dropped", mapOf("partner" to r.partnerId, "reason" to "too many waiting"))
            return
        }
        try {
            timer.schedule({ retry(r, 1) }, 1, java.util.concurrent.TimeUnit.SECONDS)
        } catch (e: java.util.concurrent.RejectedExecutionException) { pending.decrementAndGet() }
    }

    private fun retry(r: PartnerReceipt, attempt: Int) {
        try {
            if (settle(r)) { pending.decrementAndGet(); return }
            if (attempt == 1) {
                timer.schedule({ retry(r, 2) }, 3, java.util.concurrent.TimeUnit.SECONDS)
                return
            }
            pending.decrementAndGet()
            fromDatabase(r)
        } catch (e: java.util.concurrent.RejectedExecutionException) { pending.decrementAndGet() }
    }

    private fun fromDatabase(r: PartnerReceipt) {
        val m = try { durable?.report(r) } catch (e: Exception) {
            audit.record("receipt.failed", mapOf("partner" to r.partnerId, "error" to e.javaClass.simpleName)); return
        }
        if (m == null) {
            audit.record("receipt.unmatched", mapOf("partner" to r.partnerId))
            try { unmatched?.invoke(r) } catch (e: Exception) { audit.record("receipt.unmatched_failed", mapOf("error" to e.javaClass.simpleName)) }
            return
        }
        if (m.door == "smpp" && m.wantsReceipt) {
            reports.track(m.ref, m.accountId, m.source, m.destination, m.acceptedAt, m.parts)
            // What the database settled on, not what this report said.
            reports.report(m.ref, m.state, r.error)
        }
    }

    fun forget(partnerId: String, partnerRef: String) { inFlight.take(partnerId, partnerRef) }

    private fun settle(r: PartnerReceipt): Boolean {
        val hit = inFlight.take(r.partnerId, r.partnerRef) ?: return false
        // "dlr:" marks a network's delivery-report code, so it is never read as an SMPP status (gw_error_meaning).
        hit.dbId?.let { status?.record(it, r.state.reportWord(), r.error.takeIf { e -> e != 0 }?.let { e -> "dlr:$e" }) }
        reports.report(hit.messageId, r.state, r.error)
        return true
    }

    override fun close() { timer.shutdownNow() }
}
