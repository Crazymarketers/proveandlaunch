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
import com.proveandlaunch.smsgateway.policy.InMemoryDnd
import com.proveandlaunch.smsgateway.text.Network
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals

class CampaignFeederTest {
    private val ledger = InMemoryLedger().apply { credit("tenant-1", "NGN", 1_000_000) }
    private val audit = MemoryAuditSink()
    private val prices = InMemoryPriceBook().apply { MessageClass.entries.forEach { c -> Network.entries.forEach { n -> set("NG", n, c, "NGN", 400) } } }
    private val gw = Gateway.start(GatewayConfig(host = "127.0.0.1", port = 0), InMemoryAccountStore(listOf(TestAccounts.acme())), prices,
        ledger, InMemoryDnd(setOf(2348099999999L)), ContentFilter(emptyList()), LoopbackSender(), audit, Clock.systemUTC())

    private class Store(var campaign: Campaign, numbers: List<Long>) : CampaignStore {
        val waiting = numbers.mapIndexed { i, n -> Recipient(i + 1, n) }.toMutableList()
        val results = mutableListOf<Pair<Int, Boolean>>()
        var status = "running"; var reason: String? = null
        override fun due() = if (status == "running") listOf(campaign) else emptyList()
        override fun take(campaignId: String, limit: Int) = waiting.take(limit)
        override fun mark(campaignId: String, results: List<Pair<Int, Boolean>>, pause: String?): String {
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
}
