package com.proveandlaunch.smsgateway.db

import java.math.BigDecimal
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * The gateway's price order (PriceTable) must match messaging.price_at, or the API's estimate and the early "no price"
 * refusal would disagree with what gw_accept charges. Reseller markups (migration 0121) sit after the business's own
 * price and before its plan.
 */
class PriceTableTest {
    private fun k(tenant: String?, plan: String? = null, network: String = "*", cls: String = "*") = PriceTable.Key(tenant, plan, "NG", network, cls)
    private val list = mapOf(k(null) to 1_000_000L)

    @Test fun `a customer pays its reseller's price plus the markup`() {
        val t = PriceTable(list, emptyMap(), resellers = mapOf(Triple("c", "NG", "*") to ResellerMarkup("r", BigDecimal("20"), 100_000)))
        assertEquals(1_300_000, t.price("c", "NG", "mtn", "marketing"))
        assertEquals(1_000_000, t.price("r", "NG", "mtn", "marketing"))
    }

    @Test fun `the business's own price beats its reseller's and its plan's`() {
        val t = PriceTable(list + (k("c") to 900_000L) + (k(null, "p") to 800_000L), mapOf("c" to "p"),
            resellers = mapOf(Triple("c", "NG", "*") to ResellerMarkup("r", BigDecimal("50"), 0)))
        assertEquals(900_000, t.price("c", "NG", "mtn", "marketing"))
    }

    @Test fun `the reseller level beats the customer's plan`() {
        val t = PriceTable(list + (k(null, "p") to 800_000L), mapOf("c" to "p"),
            resellers = mapOf(Triple("c", "NG", "*") to ResellerMarkup("r", BigDecimal("10"), 0)))
        assertEquals(1_100_000, t.price("c", "NG", "mtn", "marketing"))
    }

    @Test fun `the customer's own line beats a line for all customers whatever its network`() {
        val t = PriceTable(list, emptyMap(), resellers = mapOf(
            Triple("c", "NG", "mtn") to ResellerMarkup("r", BigDecimal("50"), 0, own = false),
            Triple("c", "NG", "*") to ResellerMarkup("r", BigDecimal("10"), 0, own = true)))
        assertEquals(1_100_000, t.price("c", "NG", "mtn", "marketing"))
        // With both lines for all customers, the exact network wins.
        val u = PriceTable(list, emptyMap(), resellers = mapOf(
            Triple("c", "NG", "mtn") to ResellerMarkup("r", BigDecimal("50"), 0),
            Triple("c", "NG", "*") to ResellerMarkup("r", BigDecimal("10"), 0)))
        assertEquals(1_500_000, u.price("c", "NG", "mtn", "marketing"))
    }

    @Test fun `markups chain up a super reseller's tree and round up`() {
        val t = PriceTable(list, emptyMap(), resellers = mapOf(
            Triple("mid", "NG", "*") to ResellerMarkup("top", BigDecimal("10"), 0),
            Triple("end", "NG", "*") to ResellerMarkup("mid", BigDecimal("33.33"), 1)))
        // 1,100,000 * 1.3333 + 1 = 1,466,631 (ceil).
        assertEquals(1_466_631, t.price("end", "NG", "mtn", "marketing"))
    }

    @Test fun `a reseller with no price leaves the customer on its own levels`() {
        val t = PriceTable(emptyMap(), emptyMap(), resellers = mapOf(Triple("c", "NG", "*") to ResellerMarkup("r", BigDecimal("10"), 0)))
        assertNull(t.price("c", "NG", "mtn", "marketing"))
    }

    @Test fun `a loop in the tree stops after three levels`() {
        val t = PriceTable(list, emptyMap(), resellers = mapOf(
            Triple("a", "NG", "*") to ResellerMarkup("b", BigDecimal("0"), 1),
            Triple("b", "NG", "*") to ResellerMarkup("a", BigDecimal("0"), 1)))
        assertEquals(1_000_003, t.price("a", "NG", "mtn", "marketing"))
    }
}
