package com.proveandlaunch.smsgateway.db

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/** The reply words the gateway recognises match the app's texting module: the whole reply is the word. */
class PgInboundTest {
    @Test fun `STOP, START and HELP are recognised only as the whole reply`() {
        for (w in listOf("STOP", " stop ", "Stop.", "unsubscribe", "opt out", "opt-out", "STOPALL", "end!")) assertEquals("stop", PgInbound.keyword(w), w)
        assertEquals("start", PgInbound.keyword("start"))
        assertEquals("help", PgInbound.keyword("help?"))
        for (w in listOf("please stop", "stop it", "", "stopping")) assertNull(PgInbound.keyword(w), w)
    }

    @Test fun `only a lost connection, a timeout or a conflict is worth a resend`() {
        for (st in listOf("08006", "57014", "40001", "53300")) assertEquals(true, PgInbound.transient(java.sql.SQLException("x", st)), st)
        for (st in listOf("P0001", "22P02", "23503", "42501")) assertEquals(false, PgInbound.transient(java.sql.SQLException("x", st)), st)
    }
}
