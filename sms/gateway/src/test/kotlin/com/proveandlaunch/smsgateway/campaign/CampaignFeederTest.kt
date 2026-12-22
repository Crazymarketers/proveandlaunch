// The campaign feeder: each campaign's speed, promo hours, pausing for credit, and the same acceptance rules as SMPP.
package com.proveandlaunch.smsgateway.campaign

import com.proveandlaunch.smsgateway.Gateway
import com.proveandlaunch.smsgateway.GatewayConfig
import com.proveandlaunch.smsgateway.InMemoryAccountStore
import com.proveandlaunch.smsgateway.LoopbackSender
import com.proveandlaunch.smsgateway.MessageClass
import com.proveandlaunch.smsgateway.TestAccounts
import com.proveandlaunch.smsgateway.billing.InMemoryLedger
import com.proveandlaunch.smsgateway.billing.InMemoryPriceBook
import com.proveandlaunch.smsgateway.ops.MemoryAuditSink
import com.proveandlaunch.smsgateway.policy.ContentFilter
import com.proveandlaunch.smsgateway.policy.ContentRule
import com.proveandlaunch.smsgateway.policy.RuleLevel
import com.proveandlaunch.smsgateway.policy.InMemoryDnd
import com.proveandlaunch.smsgateway.text.Network
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class CampaignFeederTest {
    private val ledger = InMemoryLedger().apply { credit("tenant-1", "NGN", 1_000_000) }
    private val audit = MemoryAuditSink()
    private val prices = InMemoryPriceBook().apply { MessageClass.entries.forEach { c -> Network.entries.forEach { n -> set("NG", n, c, "NGN", 400) } } }
    private val gw = Gateway.start(GatewayConfig(host = "127.0.0.1", port = 0), InMemoryAccountStore(listOf(TestAccounts.acme())), prices,
        ledger, InMemoryDnd(setOf(2348099999999L)), ContentFilter(emptyList()), LoopbackSender(), audit, Clock.systemUTC())

    private class Store(var campaign: Campaign, numbers: List<Long>, val others: List<Campaign> = emptyList()) : CampaignStore {
        val waiting = numbers.mapIndexed { i, n -> Recipient(i + 1, n) }.toMutableList()
        val marks = mutableListOf<Pair<String, String?>>()
        val results = mutableListOf<Pair<Int, Boolean>>()
        var status = "running"; var reason: String? = null
        override fun due() = (if (status == "running") listOf(campaign) else emptyList()) + others
        override fun take(campaignId: String, limit: Int) = waiting.take(limit)
        override fun mark(campaignId: String, results: List<Pair<Int, Boolean>>, pause: String?): String {
            marks += campaignId to pause
            if (campaignId != campaign.id) return "running"
            this.results += results
            waiting.removeAll { w -> results.any { it.first == w.seq } }
            if (pause != null) { status = "paused"; reason = pause } else if (waiting.isEmpty()) status = "done"
            return status
        }
    }

    private fun campaign(cls: MessageClass = MessageClass.TRANSACTIONAL, perMinute: Int = 120, canText: Boolean = true) =
        Campaign("c-1", "tenant-1", "ACME", cls, "enc", perMinute, canText, setOf("ACME"))
    // 10:00 in Lagos (09:00 UTC), inside promo hours.
    private val day = Clock.fixed(Instant.parse("2026-12-14T09:00:00Z"), ZoneOffset.UTC)
    private fun feeder(store: Store, clock: Clock = day) = CampaignFeeder(store, gw.pipeline, { _, _, _ -> "Your order shipped" }, audit, clock,
        currency = "NGN", everyMs = 0)

    @AfterTest fun tearDown() = gw.close()

    @Test fun `numbers are released at the campaign's speed, refused ones counted, and it ends done`() {
        val store = Store(campaign(perMinute = 120), listOf(2348031234567, 2348031234568, 123, 2348031234569))
        // 120 a minute is 2 a second; a fixed clock gives one second's worth.
        assertEquals(2, feeder(store).runOnce())
        assertEquals(listOf(1 to true, 2 to true), store.results)
        assertEquals(800, 1_000_000 - ledger.balance("tenant-1", "NGN"))
        feeder(store).runOnce()
        assertEquals(listOf(1 to true, 2 to true, 3 to false, 4 to true), store.results)
        assertEquals("done", store.status)
    }

    @Test fun `promotions wait for promo hours instead of being charged at night`() {
        val night = Clock.fixed(Instant.parse("2026-12-14T21:30:00Z"), ZoneOffset.UTC)
        val store = Store(campaign(cls = MessageClass.MARKETING), listOf(2348031234567))
        assertEquals(0, feeder(store, night).runOnce())
        assertEquals(1_000_000, ledger.balance("tenant-1", "NGN"))
        assertEquals(1, feeder(store).runOnce())
    }

    @Test fun `out of credit pauses the campaign with the rest still waiting`() {
        ledger.credit("tenant-1", "NGN", -(1_000_000 - 500))
        val store = Store(campaign(perMinute = 600), listOf(2348031234567, 2348031234568, 2348031234569))
        feeder(store).runOnce()
        assertEquals(listOf(1 to true), store.results)
        assertEquals("paused" to "no_credit", store.status to store.reason)
        assertEquals(2, store.waiting.size)
    }

    @Test fun `a business that can't text has its campaign paused, nothing sent`() {
        val store = Store(campaign(canText = false), listOf(2348031234567))
        assertEquals(0, feeder(store).runOnce())
        assertEquals("paused" to "not_allowed", store.status to store.reason)
    }

    @Test fun `a campaign-wide refusal pauses the campaign with its numbers still waiting (S-068)`() {
        val store = Store(campaign(perMinute = 600), listOf(2348031234567, 2348031234568))
        // A sender name no network can carry is about the whole campaign: paused, nothing marked refused.
        store.campaign = store.campaign.copy(sender = "Not-a-valid-name")
        assertEquals(0, feeder(store).runOnce())
        assertEquals("paused" to "bad_sender", store.status to store.reason)
        assertEquals(emptyList(), store.results)
        assertEquals(2, store.waiting.size)
    }

    @Test fun `a held text pauses the whole campaign for review, and once reviewed goes out unheld (S-069)`() {
        val held = Gateway.start(GatewayConfig(host = "127.0.0.1", port = 0), InMemoryAccountStore(listOf(TestAccounts.acme())), prices,
            ledger, InMemoryDnd(emptySet()), ContentFilter(listOf(ContentRule("order shipped", RuleLevel.HOLD))), LoopbackSender(), audit, Clock.systemUTC())
        held.use { g ->
            val store = Store(campaign(perMinute = 600), listOf(2348031234567))
            val f = CampaignFeeder(store, g.pipeline, { _, _, _ -> "Your order shipped" }, audit, day, currency = "NGN", everyMs = 0)
            assertEquals(0, f.runOnce())
            assertEquals("paused" to "review", store.status to store.reason)
            assertEquals(1_000_000, ledger.balance("tenant-1", "NGN"))
            store.status = "running"; store.campaign = store.campaign.copy(reviewed = true)
            assertEquals(1, f.runOnce())
            assertTrue(audit.events().none { it.contains("message.held") })
        }
    }

    @Test fun `a number accepted before a restart is marked done without being sent through again (S-068)`() {
        val store = Store(campaign(perMinute = 600), emptyList())
        store.waiting += Recipient(1, 2348099999999, "00000000000000aa", accepted = true)
        assertEquals(1, feeder(store).runOnce())
        assertEquals(listOf(1 to true), store.results)
        // Not charged again (and the DND number wasn't refused).
        assertEquals(1_000_000, ledger.balance("tenant-1", "NGN"))
    }

    @Test fun `one failing campaign doesn't stop the others, and pauses after three rounds (S-070)`() {
        val broken = campaign().copy(id = "c-2", tenantId = "tenant-2")
        val store = Store(campaign(perMinute = 600), listOf(2348031234567, 2348031234568, 2348031234569), others = listOf(broken))
        val f = CampaignFeeder(store, gw.pipeline, { _, ref, _ -> if (ref == "campaign:c-2") error("can't open") else "Hi" }, audit, day,
            currency = "NGN", everyMs = 0)
        repeat(3) { f.runOnce() }
        assertEquals("done", store.status)
        assertTrue(store.marks.contains("c-2" to "failing"))
    }

    @Test fun `one business's campaigns share one round's allowance (S-070)`() {
        val second = campaign(perMinute = 6000).copy(id = "c-3")
        val store = Store(campaign(perMinute = 6000), (0L until 50).map { 2348031230000 + it }, others = listOf(second))
        val f = CampaignFeeder(store, gw.pipeline, { _, _, _ -> "Hi" }, audit, day, maxPerRound = 20, currency = "NGN", everyMs = 0)
        // The first campaign uses the whole allowance of 20 (its burst allows 100); the second gets none this round.
        assertEquals(20, f.runOnce())
    }
}
