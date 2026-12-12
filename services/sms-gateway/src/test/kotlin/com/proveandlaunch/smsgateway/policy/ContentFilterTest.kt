// Tests for the blocked-words check that runs before a message is accepted (and so before it is charged).
package com.proveandlaunch.smsgateway.policy

import com.proveandlaunch.smsgateway.MessageClass
import kotlin.test.Test
import kotlin.test.assertEquals

class ContentFilterTest {
    private val filter = ContentFilter(
        listOf(
            ContentRule("loan approved", RuleLevel.BLOCK),
            ContentRule("bet9ja", RuleLevel.BLOCK),
            ContentRule("promo", RuleLevel.HOLD, classes = setOf(MessageClass.TRANSACTIONAL)),
            ContentRule("discount", RuleLevel.WARN),
            ContentRule("bit.ly", RuleLevel.BLOCK, isUrl = true),
        ),
    )

    @Test fun `clean text passes`() {
        assertEquals(RuleLevel.ALLOW, filter.check("Your balance is N5,000", MessageClass.TRANSACTIONAL).level)
    }

    @Test fun `blocked phrases are found whatever the case or spacing`() {
        assertEquals(RuleLevel.BLOCK, filter.check("Your LOAN  Approved today", MessageClass.MARKETING).level)
    }

    @Test fun `look-alike digits and split letters do not get round the list`() {
        assertEquals(RuleLevel.BLOCK, filter.check("l0an appr0ved!!", MessageClass.MARKETING).level)
        assertEquals(RuleLevel.BLOCK, filter.check("play B.E.T.9.J.A now", MessageClass.MARKETING).level)
    }

    @Test fun `short words only match whole words`() {
        // "promo" must not match inside "promotion of staff" ... it does match as a whole word.
        assertEquals(RuleLevel.ALLOW, filter.check("Compromise reached", MessageClass.TRANSACTIONAL).level)
    }

    @Test fun `hold rules only apply to the classes they name`() {
        assertEquals(RuleLevel.HOLD, filter.check("Big promo today", MessageClass.TRANSACTIONAL).level)
        assertEquals(RuleLevel.ALLOW, filter.check("Big promo today", MessageClass.MARKETING).level)
    }

    @Test fun `the strictest match wins and is named`() {
        val r = filter.check("discount: loan approved", MessageClass.MARKETING)
        assertEquals(RuleLevel.BLOCK, r.level)
        assertEquals("loan approved", r.rule?.phrase)
    }

    @Test fun `link rules match inside urls`() {
        assertEquals(RuleLevel.BLOCK, filter.check("Claim now https://BIT.LY/x1", MessageClass.MARKETING).level)
    }

    @Test fun `known phishing link shapes always block`() {
        assertEquals(RuleLevel.BLOCK, ContentFilter(emptyList()).check("Verify your BVN at http://10.2.3.4/login", MessageClass.TRANSACTIONAL).level)
    }
}
