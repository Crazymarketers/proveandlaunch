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
) : AutoCloseable {
    @Volatile private var running = true

    /** The port actually listened on (differs from the config when it asked for port 0). */
    val port: Int get() = front.port

    override fun close() {
        running = false
        sendLoop.interrupt()
        sweeper?.interrupt()
        front.close()
        workers.shutdownNow()
        workers.awaitTermination(5, TimeUnit.SECONDS)
    }

    companion object {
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
        ): Gateway {
            val workers = Executors.newCachedThreadPool(Thread.ofPlatform().name("smsgw-worker-", 0).daemon(true).factory())
            val queue = LaneQueue(config.maxQueuedTotal)
            val binds = BindRegistry()
            val reports = ReportDispatcher(audit, clock, workers, config.maxPendingReports)
            // Database rows this gateway already has in memory (queued or being sent), so the sweep never adds one twice.
            val known = ConcurrentHashMap.newKeySet<Long>()
            val track: (com.proveandlaunch.smsgateway.queue.QueuedMessage) -> Unit = { m ->
                m.dbId?.let(known::add)
                if (m.wantsReceipt) reports.track(m.messageId, m.accountId, m.source, m.destination, m.acceptedAt, m.message.parts)
            }
            // Adds a message found in the database (restart or sweep); false when the queue is full, so the rest wait.
            val enqueue: (com.proveandlaunch.smsgateway.queue.QueuedMessage) -> Boolean = { m ->
                if (queue.tryReserve(m.accountId, Int.MAX_VALUE)) { track(m); queue.add(m, hold = false); true } else false
            }
            val pipeline = AcceptPipeline(prices, store ?: com.proveandlaunch.smsgateway.accept.LedgerMessageStore(ledger), dnd, filter, queue, clock,
                maxParts = config.maxParts, defaultCountry = config.defaultCountry, onAccepted = track)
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
                    // Past its expiry: never sent (it was charged at acceptance; refunds are manual, sms/design/money.md).
                    val expires = msg.expiresAt
                    if (expires != null && !clock.instant().isBefore(expires)) {
                        id?.let { status?.record(it, "expired", null); known.remove(it) }
                        reports.report(msg.messageId, ReportState.EXPIRED, 0)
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
                        id?.let { status?.record(it, outcome.state.statusWord(), outcome.error.takeIf { e -> e != 0 }?.toString()); known.remove(it) }
                        reports.report(msg.messageId, outcome.state, outcome.error)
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
            gw = Gateway(front, loop, sweeper, workers, binds, reports, queue)
            front.start()
            loop.start()
            sweeper?.start()
            audit.record("gateway.started", mapOf("port" to front.port, "tls" to (config.tls != null)))
            return gw
        }
    }
}
