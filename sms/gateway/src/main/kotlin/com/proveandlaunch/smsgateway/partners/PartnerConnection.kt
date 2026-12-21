// What the router needs from a partner, whichever way we reach it: SMPP binds (PartnerLink) or a partner's HTTP API
// (HttpPartnerLink, owner 21 Dec 2026: "We need to get SMS through third party who provide HTTP as their connection").
package com.proveandlaunch.smsgateway.partners

import com.proveandlaunch.smsgateway.queue.QueuedMessage

/** One partner as the router uses it. Implementations never log a password, a number or a text. */
interface PartnerConnection : AutoCloseable {
    /** The partner's settings as loaded; compared at reload to decide whether to reconnect. */
    val partner: Partner
    /** Whether a send could be tried now (a bind is up, or the HTTP partner isn't failing). */
    fun isUp(): Boolean
    /** Connections up now, for the health report every 30 seconds. HTTP partners report 1 while usable. */
    fun bindsUp(): Int
    /** Hands one message to the partner: sent (with its id), worth trying elsewhere, or failed for good. */
    fun submit(msg: QueuedMessage): Attempt
}
