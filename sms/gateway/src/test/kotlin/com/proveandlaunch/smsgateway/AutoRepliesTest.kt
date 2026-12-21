// The automatic answers to HELP and STOP (migration 0109) go back on the partner the reply came from, from the number
// the phone texted, as one transactional text; a partner that is down or a full backlog drops them with a log line.
package com.proveandlaunch.smsgateway

import com.proveandlaunch.smsgateway.ops.MemoryAuditSink
import com.proveandlaunch.smsgateway.partners.Attempt
import com.proveandlaunch.smsgateway.partners.Partner
import com.proveandlaunch.smsgateway.partners.PartnerConnection
import com.proveandlaunch.smsgateway.policy.BlockedCountries
import com.proveandlaunch.smsgateway.policy.ContentFilter
import com.proveandlaunch.smsgateway.policy.ContentRule
import com.proveandlaunch.smsgateway.policy.RuleLevel
import com.proveandlaunch.smsgateway.queue.QueuedMessage
import java.time.Clock
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class AutoRepliesTest {
    private class Fake(val up: Boolean, val gate: CountDownLatch? = null) : PartnerConnection {
        override val partner = Partner("p1", "fake", "127.0.0.1", 2775, false, "plgw", 1, 10, 10, "NGN", "active")
        val sent = CopyOnWriteArrayList<QueuedMessage>()
        override fun isUp() = up
        override fun bindsUp() = if (up) 1 else 0
        override fun submit(msg: QueuedMessage): Attempt { gate?.await(5, TimeUnit.SECONDS); sent += msg; return Attempt.Sent("abc") }
        override fun close() {}
    }

    private val reply = AutoReply("p1", "55123", 254712345678, "KE", "Acme: call 0800 000 000.")

    @Test fun `an answer goes on the partner it came from, from the number the phone texted`() {
        val link = Fake(up = true)
        val audit = MemoryAuditSink()
        AutoReplies({ id -> link.takeIf { id == "p1" } }, audit, Clock.systemUTC()).use { it.deliver(reply) }
        val m = link.sent.single()
        assertEquals("55123", m.source); assertEquals(254712345678, m.destination); assertEquals(MessageClass.TRANSACTIONAL, m.messageClass)
        assertTrue(audit.events().any { it.contains("auto_reply.sent") })
    }

    @Test fun `a partner that is down or unknown sends nothing, and a full backlog drops instead of blocking`() {
        val audit = MemoryAuditSink()
        val down = Fake(up = false)
        AutoReplies({ down }, audit, Clock.systemUTC()).use { it.deliver(reply) }
        AutoReplies({ null }, audit, Clock.systemUTC()).use { it.deliver(reply) }
        assertTrue(down.sent.isEmpty())
        assertEquals(2, audit.events().count { it.contains("auto_reply.not_sent") })

        val gate = CountDownLatch(1)
        val slow = Fake(up = true, gate = gate)
        AutoReplies({ slow }, audit, Clock.systemUTC(), backlog = 1).use { a ->
            repeat(5) { a.send(reply) } // one sending, one waiting, three dropped
            assertEquals(3, audit.events().count { it.contains("auto_reply.dropped") })
            gate.countDown()
        }
        assertEquals(2, slow.sent.size)
    }

    @Test fun `an answer to a blocked country or with a spam word is not sent`() {
        val link = Fake(up = true)
        val audit = MemoryAuditSink()
        AutoReplies({ link }, audit, Clock.systemUTC(), blocked = BlockedCountries(setOf("KE"))).use { it.deliver(reply) }
        AutoReplies({ link }, audit, Clock.systemUTC(), blocked = BlockedCountries(emptySet()),
            filter = ContentFilter(listOf(ContentRule("free bet", RuleLevel.SPAM)))).use { it.deliver(reply.copy(body = "Acme: FREE BET today")) }
        assertTrue(link.sent.isEmpty())
        assertEquals(2, audit.events().count { it.contains("auto_reply.not_sent") })
    }
}
