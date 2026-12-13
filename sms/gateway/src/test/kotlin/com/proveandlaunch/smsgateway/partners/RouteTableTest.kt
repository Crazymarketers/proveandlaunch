// Which partners a message is offered to, and in what order (sms/design/routing-and-failover.md).
package com.proveandlaunch.smsgateway.partners

import kotlin.test.Test
import kotlin.test.assertEquals

class RouteTableTest {
    private fun p(id: String, status: String = "active") = Partner(id, id, "h", 1, false, "s", 1, 1, 1, "NGN", status)
    private val prices = listOf(PartnerPrice("a", "NG", "*", "*", 3), PartnerPrice("b", "NG", "*", "*", 1), PartnerPrice("c", "NG", "mtn", "otp", 9))

    @Test fun `the business's own route first, then the most specific platform route`() {
        val t = RouteTable(listOf(p("a"), p("b"), p("c")), listOf(
            Route(null, "NG", "*", "*", listOf("a")),
            Route(null, "NG", "mtn", "*", listOf("b", "a")),
            Route("bank", "NG", "*", "*", listOf("c")),
        ), prices)
        assertEquals(listOf("c"), t.candidates("bank", "NG", "mtn", "transactional").map { it.id })
        assertEquals(listOf("b", "a"), t.candidates("shop", "NG", "mtn", "transactional").map { it.id })
        assertEquals(listOf("a"), t.candidates("shop", "NG", "glo", "transactional").map { it.id })
    }

    @Test fun `with no route, any partner priced for the country, cheapest first`() {
        val t = RouteTable(listOf(p("a"), p("b"), p("c")), emptyList(), prices)
        assertEquals(listOf("b", "a"), t.candidates("shop", "NG", "glo", "marketing").map { it.id })
        assertEquals(listOf("b", "a"), t.candidates("shop", "NG", "mtn", "marketing").map { it.id })
        // c is priced only for MTN OTP, and at 9 it is the dearest, so it comes last.
        assertEquals(listOf("b", "a", "c"), t.candidates("shop", "NG", "mtn", "otp").map { it.id })
        assertEquals(emptyList(), t.candidates("shop", "GH", "x", "otp"))
    }

    @Test fun `demoted partners go last, and partners that aren't loaded are skipped`() {
        val t = RouteTable(listOf(p("a", "demoted"), p("b")), listOf(Route(null, "NG", "*", "*", listOf("a", "gone", "b"))), prices)
        assertEquals(listOf("b", "a"), t.candidates("shop", "NG", "mtn", "otp").map { it.id })
    }
}
