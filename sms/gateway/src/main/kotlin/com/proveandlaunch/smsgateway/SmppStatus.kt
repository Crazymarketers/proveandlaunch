// SMPP command_status values the gateway answers with. Standard codes come from the SMPP 3.4 specification
// (section 5.1.3); our own refusals use the vendor range 0x400-0x4FF so clients can tell them apart.
package com.proveandlaunch.smsgateway

/** The command_status codes we send back. Documented for customers in sms/gateway/README.md. */
object SmppStatus {
    const val ESME_ROK = 0x00
    const val ESME_RINVMSGLEN = 0x01
    const val ESME_RINVCMDID = 0x03
    const val ESME_RINVBNDSTS = 0x04
    const val ESME_RSYSERR = 0x08
    const val ESME_RINVSRCADR = 0x0A
    const val ESME_RINVDSTADR = 0x0B
    const val ESME_RBINDFAIL = 0x0D
    const val ESME_RINVPASWD = 0x0E
    const val ESME_RMSGQFUL = 0x14
    const val ESME_RINVSERTYP = 0x15
    const val ESME_RSUBMITFAIL = 0x45
    const val ESME_RTHROTTLED = 0x58
    /** Invalid scheduled delivery time (SMPP 3.4): the HTTP send_at is too far ahead. */
    const val ESME_RINVSCHED = 0x61

    /** Marketing message to a number on the Do-Not-Disturb list. Refused before acceptance, so never charged. */
    const val VENDOR_DND = 0x401

    /** The text matched a blocked word or link (super admin content rules). */
    const val VENDOR_BLOCKED_CONTENT = 0x402

    /** Not enough credit in the login's billing currency. */
    const val VENDOR_NO_CREDIT = 0x403

    /** The person's SMS allowance from their owner doesn't cover the message (migration 0106, finding S-221). */
    const val VENDOR_ALLOWANCE_USED = 0x404

    /** The owner's rules don't let this person send now (SMS service taken away, or the person no longer active). */
    const val VENDOR_NOT_ALLOWED_BY_OWNER = 0x405
}
