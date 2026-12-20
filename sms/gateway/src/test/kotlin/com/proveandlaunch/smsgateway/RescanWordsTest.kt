// Messages the gateway picks up again from the database (a held text the super admin released, a save whose answer
// was lost, a restart) are checked against today's spam and blocked words before they can go (finding S-228).
package com.proveandlaunch.smsgateway

import com.proveandlaunch.smsgateway.billing.InMemoryLedger
import com.proveandlaunch.smsgateway.billing.InMemoryPriceBook
import com.proveandlaunch.smsgateway.billing.Money
import com.proveandlaunch.smsgateway.ops.MemoryAuditSink
import com.proveandlaunch.smsgateway.policy.ContentFilter
import com.proveandlaunch.smsgateway.policy.ContentRule
import com.proveandlaunch.smsgateway.policy.InMemoryDnd
import com.proveandlaunch.smsgateway.policy.RuleLevel
import com.proveandlaunch.smsgateway.queue.QueuedMessage
import com.proveandlaunch.smsgateway.text.Network
import com.proveandlaunch.smsgateway.text.SmsText
import java.time.Clock
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class RescanWordsTest {
    private fun message(dbId: Long, text: String) = QueuedMessage("%016x".format(dbId), "acc-1", "tenant-1", MessageClass.TRANSACTIONAL, "ACME",
        2348031234567, "NG", Network.MTN, SmsText.fromString(text), Money(400, "NGN"), Instant.now(), Instant.now(), false, dbId = dbId,
        expiresAt = Instant.now().plusSeconds(3600))

    @Test fun `a released or re-read message with a spam word added since is finished as undelivered and never sent`() {
        val sent = CopyOnWriteArrayList<Long>()
        val recorded = ConcurrentHashMap<Long, Pair<String, String?>>()
        val durable = object : Durable {
            override fun claim(dbId: Long) = true
            override fun scan(before: Instant?, known: (Long) -> Boolean, add: (QueuedMessage) -> Boolean): Int {
                add(message(1, "Your FREE B.E.T is ready")); add(message(2, "Your code is 1234")); return 2
            }
        }
        val gw = Gateway.start(
            GatewayConfig(host = "127.0.0.1", port = 0), accounts = InMemoryAccountStore(listOf(TestAccounts.acme())), prices = InMemoryPriceBook(),
            ledger = InMemoryLedger(), dnd = InMemoryDnd(emptySet()), filter = ContentFilter(listOf(ContentRule("free bet", RuleLevel.SPAM))),
            sender = MessageSender { m -> sent += m.dbId!!; SendOutcome(ReportState.DELIVRD) }, audit = MemoryAuditSink(), clock = Clock.systemUTC(),
            status = StatusSink { id, s, e -> recorded[id] = s to e }, durable = durable,
        )
        gw.use {
            val until = System.currentTimeMillis() + 5_000
            while (System.currentTimeMillis() < until && (2L !in sent || !recorded.containsKey(1L))) Thread.sleep(20)
        }
        assertEquals("failed" to "1026", recorded[1])
        assertTrue(1L !in sent, "the spam message reached a partner")
        assertTrue(2L in sent, "the clean message should still go")
    }
}
