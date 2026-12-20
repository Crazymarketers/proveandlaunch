// Tests for the per-login speed limit (messages per second, with a short burst allowance).
package com.proveandlaunch.smsgateway.policy

import com.proveandlaunch.smsgateway.FakeClock
import java.time.Duration
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class TokenBucketTest {
    @Test fun `allows the burst, then refills at the rate`() {
        val clock = FakeClock()
        val bucket = TokenBucket(ratePerSecond = 10.0, burst = 10, clock = clock)
        repeat(10) { assertTrue(bucket.tryTake()) }
        assertFalse(bucket.tryTake())
        clock.advance(Duration.ofMillis(100))
        assertTrue(bucket.tryTake())
        assertFalse(bucket.tryTake())
        clock.advance(Duration.ofSeconds(60))
        repeat(10) { assertTrue(bucket.tryTake()) }
        assertFalse(bucket.tryTake(), "an idle login never saves up more than the burst")
    }
}
