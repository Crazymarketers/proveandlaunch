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
            /** Messages accepted before a restart, to send first (db/Recovery.kt). */
            recovered: List<com.proveandlaunch.smsgateway.queue.QueuedMessage> = emptyList(),
        ): Gateway {
            val workers = Executors.newCachedThreadPool(Thread.ofPlatform().name("smsgw-worker-", 0).daemon(true).factory())
            val queue = LaneQueue(config.maxQueuedTotal)
            val binds = BindRegistry()
            val reports = ReportDispatcher(audit, clock, workers, config.maxPendingReports)
            val track: (com.proveandlaunch.smsgateway.queue.QueuedMessage) -> Unit = { m ->
                if (m.wantsReceipt) reports.track(m.messageId, m.accountId, m.source, m.destination, m.acceptedAt, m.message.parts)
            }
            val pipeline = AcceptPipeline(prices, store ?: com.proveandlaunch.smsgateway.accept.LedgerMessageStore(ledger), dnd, filter, queue, clock,
                maxParts = config.maxParts, defaultCountry = config.defaultCountry, onAccepted = track)
            // Recovered messages go back in the queue (and their reports are tracked again) before any new traffic.
            for (m in recovered) if (queue.tryReserve(m.accountId, Int.MAX_VALUE)) { track(m); queue.add(m, hold = false) }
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
                    // Past its expiry: never sent (it was charged at acceptance; refunds are manual, sms/design/money.md).
                    val expires = msg.expiresAt
                    if (expires != null && !clock.instant().isBefore(expires)) {
                        msg.dbId?.let { status?.record(it, "expired", null) }
                        reports.report(msg.messageId, ReportState.EXPIRED, 0)
                        continue
                    }
                    msg.dbId?.let { status?.record(it, "submitting", null) }
                    workers.execute {
                        val outcome = try { sender.send(msg) } catch (e: Exception) {
                            audit.record("send.failed", mapOf("account" to msg.accountId, "error" to e.javaClass.simpleName))
                            SendOutcome(ReportState.UNDELIV, 1)
                        }
                        msg.dbId?.let { status?.record(it, outcome.state.statusWord(), outcome.error.takeIf { e -> e != 0 }?.toString()) }
                        reports.report(msg.messageId, outcome.state, outcome.error)
                    }
                }
            }
            gw = Gateway(front, loop, workers, binds, reports, queue)
            front.start()
            loop.start()
            audit.record("gateway.started", mapOf("port" to front.port, "tls" to (config.tls != null)))
            return gw
        }
    }
}
