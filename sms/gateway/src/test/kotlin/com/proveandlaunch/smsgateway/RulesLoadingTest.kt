// The super admin's rules as the gateway reads them (finding S-040): an unknown action blocks, and sender rules
// apply to the sender name, catching look-alike spellings.
package com.proveandlaunch.smsgateway

import com.proveandlaunch.smsgateway.policy.ContentFilter
import com.proveandlaunch.smsgateway.policy.ContentRule
import com.proveandlaunch.smsgateway.policy.RuleLevel
import kotlin.test.Test
import kotlin.test.assertEquals

class RulesLoadingTest {
    @Test fun `an action we don't know is treated as block`() {
        assertEquals(RuleLevel.BLOCK, ruleLevel("quarantine"))
        assertEquals(RuleLevel.BLOCK, ruleLevel(null))
        assertEquals(RuleLevel.HOLD, ruleLevel("hold"))
        assertEquals(RuleLevel.WARN, ruleLevel("warn"))
        assertEquals(RuleLevel.SPAM, ruleLevel("spam"))
    }

    @Test fun `sender rules match the sender name, not the text, and can be swapped while running`() {
        val f = ContentFilter(listOf(ContentRule("bank", RuleLevel.BLOCK, forSender = true)))
        assertEquals(RuleLevel.BLOCK, f.checkSender("B4NK-NG", MessageClass.TRANSACTIONAL).level)
        assertEquals(RuleLevel.ALLOW, f.checkSender("ACME", MessageClass.TRANSACTIONAL).level)
        assertEquals(RuleLevel.ALLOW, f.check("visit your bank", MessageClass.TRANSACTIONAL).level)
        f.replace(emptyList())
        assertEquals(RuleLevel.ALLOW, f.checkSender("B4NK-NG", MessageClass.TRANSACTIONAL).level)
    }
}
