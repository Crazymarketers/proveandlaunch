// Accepted messages waiting to be sent, in three priority lanes.
package com.proveandlaunch.smsgateway.queue

import com.proveandlaunch.smsgateway.MessageClass
import com.proveandlaunch.smsgateway.billing.Money
import com.proveandlaunch.smsgateway.text.Network
import com.proveandlaunch.smsgateway.text.SmsMessage
import java.time.Instant
import java.util.PriorityQueue

/** An accepted, paid-for message. The text stays in memory only; it is never written to logs. */
data class QueuedMessage(
    val messageId: String,
    val accountId: String,
    val tenantId: String,
    val messageClass: MessageClass,
    val source: String,
    val destination: Long,
    val countryIso: String,
    val network: Network?,
    val message: SmsMessage,
    val charged: Money,
    val acceptedAt: Instant,
    val releaseAt: Instant,
    val wantsReceipt: Boolean,
    /** The database row, so status changes can be recorded (null in development mode). */
    val dbId: Long? = null,
    /** After this the message is not sent (marked expired). Null in development mode means never. */
    val expiresAt: Instant? = null,
    val seq: Long = 0,
    /**
     * Matched a spam word: charged and already finished as undelivered in the database (migration 0093). The send loop
     * never hands it to a partner; it only sends the customer's delivery report, after the submit answer.
     */
    val stopped: Boolean = false,
)

/**
 * Three lanes released in [MessageClass] order (one-time codes, then transactional, then marketing). Within a lane,
 * the earliest release time goes first, then arrival order. Held messages (promo words on the transactional route)
 * wait outside the lanes until a super admin releases or drops them.
 *
 * Kept in memory in this first step. The next step writes every accepted message to Postgres before the client gets
 * its message id, so a restart loses nothing; this class then becomes the in-memory cache of what is due.
 */
class LaneQueue(private val maxTotal: Int = 50_000) {
    private val order = compareBy<QueuedMessage>({ it.releaseAt }, { it.seq })
    private val lanes = MessageClass.entries.associateWith { PriorityQueue(order) }
    private val held = LinkedHashMap<String, QueuedMessage>()
    private val perAccount = HashMap<String, Int>()
    private var seq = 0L

    /**
     * Saves a place for one message if the login has fewer than [max] waiting and the whole queue is under its cap
     * (messages live in memory in this step, so the total must fit the heap; finding S-019). Called before charging.
     */
    @Synchronized fun tryReserve(accountId: String, max: Int): Boolean {
        val n = perAccount[accountId] ?: 0
        if (n >= max || perAccount.values.sum() >= maxTotal) return false
        perAccount[accountId] = n + 1
        return true
    }

    /** Gives back a place that was reserved but not used (for example the charge failed). */
    @Synchronized fun unreserve(accountId: String) = dec(accountId)

    /** Adds a message whose place was reserved. */
    @Synchronized fun add(msg: QueuedMessage, hold: Boolean) {
        val m = msg.copy(seq = seq++)
        if (hold) held[m.messageId] = m else lanes.getValue(m.messageClass).add(m)
    }

    /** The next message due at [now], highest lane first, or null. */
    @Synchronized fun poll(now: Instant): QueuedMessage? {
        for (c in MessageClass.entries) {
            val lane = lanes.getValue(c)
            val head = lane.peek() ?: continue
            if (head.releaseAt.isAfter(now)) continue
            lane.poll()
            dec(head.accountId)
            return head
        }
        return null
    }

    /** Messages waiting in the lanes (not counting held ones). */
    @Synchronized fun size(): Int = lanes.values.sumOf { it.size }

    @Synchronized fun heldCount(): Int = held.size

    private fun dec(accountId: String) {
        val n = (perAccount[accountId] ?: 0) - 1
        if (n <= 0) perAccount.remove(accountId) else perAccount[accountId] = n
    }
}
