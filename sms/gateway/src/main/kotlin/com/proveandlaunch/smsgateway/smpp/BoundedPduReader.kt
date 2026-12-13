// Reads SMPP PDUs with a size limit. jSMPP's own reader allocates whatever command_length a peer claims, so one
// 16-byte header claiming 2 GB would exhaust memory and stop the gateway (finding S-015).
package com.proveandlaunch.smsgateway.smpp

import org.jsmpp.DefaultPDUReader
import org.jsmpp.bean.Command
import java.io.DataInputStream
import java.io.IOException

/**
 * Refuses a PDU whose command_length is below the 16-byte header or above the cap, before any memory is reserved.
 * The cap is small until the connection is bound (a bind PDU is under 100 bytes) and allows a 64 KiB
 * message_payload after. A refused length closes the connection: the byte stream can't be trusted after it.
 */
class BoundedPduReader(private val isBound: () -> Boolean) : DefaultPDUReader() {
    override fun readPDUHeader(input: DataInputStream): Command {
        val length = input.readInt()
        val max = if (isBound()) MAX_BOUND else MAX_UNBOUND
        if (length < HEADER || length > max) throw IOException("command_length $length outside 16..$max")
        return Command().apply {
            commandLength = length
            commandId = input.readInt()
            commandStatus = input.readInt()
            sequenceNumber = input.readInt()
        }
    }

    companion object {
        const val HEADER = 16
        /** Largest bind: header plus system_id 16, password 9, system_type 13, address_range 41, and the bytes between. */
        const val MAX_UNBOUND = 512
        /** submit_sm with a full 64 KiB message_payload TLV plus its other fields. */
        const val MAX_BOUND = 70 * 1024
    }
}
