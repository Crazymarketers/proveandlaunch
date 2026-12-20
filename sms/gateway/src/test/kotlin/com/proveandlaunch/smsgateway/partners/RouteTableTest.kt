// Which partners a message is offered to, and in what order (sms/design/routing-and-failover.md).
package com.proveandlaunch.smsgateway.partners

import kotlin.test.Test
import kotlin.test.assertEquals

class RouteTableTest {
    /** A partner; a demoted one was demoted automatically (gets the trickle) unless [byHand]. */
    private fun p(id: String, status: String = "active", byHand: Boolean = false) =
        Partner(id, id, "h", 1, false, "s", 1, 1, 1, "NGN", status, trickle = status == "demoted" && !byHand)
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

    @Test fun `a small share of marketing tries demoted partners first, never OTP or transactional`() {
        val routes = listOf(Route(null, "NG", "*", "*", listOf("a", "b")))
        val t = RouteTable(listOf(p("a", "demoted"), p("b")), routes, prices, trickle = { true })
        assertEquals(listOf("a", "b"), t.candidates("shop", "NG", "mtn", "marketing").map { it.id })
        assertEquals(listOf("b", "a"), t.candidates("shop", "NG", "mtn", "transactional").map { it.id })
        assertEquals(listOf("b", "a"), t.candidates("shop", "NG", "mtn", "otp").map { it.id })
        val usual = RouteTable(listOf(p("a", "demoted"), p("b")), routes, prices, trickle = { false })
        assertEquals(listOf("b", "a"), usual.candidates("shop", "NG", "mtn", "marketing").map { it.id })
        // Only demoted partners: nothing to put them in front of.
        val onlyDemoted = RouteTable(listOf(p("a", "demoted")), routes, prices, trickle = { true })
        assertEquals(listOf("a"), onlyDemoted.candidates("shop", "NG", "mtn", "marketing").map { it.id })
    }

    @Test fun `a partner demoted by hand never gets the trickle (S-105)`() {
        val routes = listOf(Route(null, "NG", "*", "*", listOf("a", "c", "b")))
        val t = RouteTable(listOf(p("a", "demoted", byHand = true), p("c", "demoted"), p("b")), routes, prices, trickle = { true })
        assertEquals(listOf("c", "b", "a"), t.candidates("shop", "NG", "mtn", "marketing").map { it.id })
        val onlyByHand = RouteTable(listOf(p("a", "demoted", byHand = true), p("b")), routes, prices, trickle = { true })
        assertEquals(listOf("b", "a"), onlyByHand.candidates("shop", "NG", "mtn", "marketing").map { it.id })
    }

    @Test fun `about one marketing message in twenty goes to the demoted partner first`() {
        val t = RouteTable(listOf(p("a", "demoted"), p("b")), listOf(Route(null, "NG", "*", "*", listOf("a", "b"))), prices)
        val first = (1..20_000).count { t.candidates("shop", "NG", "mtn", "marketing").first().id == "a" }
        kotlin.test.assertTrue(first in 700..1300, "got $first of 20000")
    }
}
