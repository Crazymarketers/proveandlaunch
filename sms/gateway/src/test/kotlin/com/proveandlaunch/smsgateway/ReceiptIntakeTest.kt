// Partner reports the gateway can't match at once wait on a small timer, and only so many at a time (finding S-043).
package com.proveandlaunch.smsgateway

import com.proveandlaunch.smsgateway.ops.MemoryAuditSink
import com.proveandlaunch.smsgateway.smpp.ReportDispatcher
import java.time.Clock
import java.util.concurrent.Executors
import kotlin.test.Test
import kotlin.test.assertEquals

class ReceiptIntakeTest {
    @Test fun `a flood of unknown reports is capped instead of using a thread each`() {
        val audit = MemoryAuditSink()
        val pool = Executors.newSingleThreadExecutor()
        val intake = ReceiptIntake(InFlightRefs(10), null, ReportDispatcher(audit, Clock.systemUTC(), pool, 10), null, audit, maxPending = 2)
        try {
            repeat(5) { intake.accept(PartnerReceipt("p", "id$it", ReportState.DELIVRD, 0)) }
            assertEquals(3, audit.events().count { it.contains("receipt.dropped") })
        } finally { intake.close(); pool.shutdownNow() }
    }
}
