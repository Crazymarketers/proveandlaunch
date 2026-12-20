// The Do-Not-Disturb check. In Nigeria DND blocks promotional messages only; transactional alerts still go.
package com.proveandlaunch.smsgateway.policy

/**
 * Numbers that must not get marketing. The list comes from the networks' DND registers plus numbers we learn from
 * DND rejections. Checked before acceptance, so a skipped number is never charged (decision 2026-12-11).
 */
fun interface DndRegistry {
    fun isDnd(msisdn: Long): Boolean
}

/** A fixed set, for tests and development. Production reads a compact sorted table loaded from Postgres. */
class InMemoryDnd(private val numbers: Set<Long>) : DndRegistry {
    override fun isDnd(msisdn: Long) = msisdn in numbers
}
