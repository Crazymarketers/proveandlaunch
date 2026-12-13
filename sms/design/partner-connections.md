# Partner connections

How the gateway talks to the partners who carry our messages to the networks (and to other countries).

## Kinds

| Kind | Used for | Notes |
| --- | --- | --- |
| SMPP 3.4 client bind | Most partners | Our main path: fast, reports come back on the same bind |
| HTTP | Partners without SMPP | One adapter per partner style; same `MessageSender` port |

Every partner sits behind the same port (`MessageSender`), with a timeout, retries with a cap, and a circuit breaker.

## SMPP binds out

- **Bind type**: transceiver where the partner allows it (send and receive on one connection); otherwise one
  transmitter plus one receiver.
- **Several binds per partner** where the agreed TPS needs it; traffic is spread across them.
- **Window**: the number of submits waiting for a response, per bind, set from the partner's limit (roughly TPS × round
  trip time). A full window means the next message waits.
- **Keep-alive**: `enquire_link` every 30 seconds; no answer in 10 seconds closes and rebinds.
- **Rebind** with growing waits (1 s, 2 s, 4 s … up to 60 s) and an alert after 1 minute down.
- **TLS** when the partner supports it; otherwise a private link or IP allow-listing, recorded per partner.
- **Credentials** are stored encrypted (vault key) and only the gateway can read them; the console shows them masked.

## Submit

1. Encode the text (GSM-7 or UCS-2), split into parts with our own concatenation header (UDH) so we control the part
   count we charged for.
2. Set source address type from the sender (alphanumeric, short code, or number), registered delivery on.
3. Store the partner's message id from `submit_sm_resp` against our part id. Some partners give ids in hex and report
   them in decimal (or the reverse); the adapter normalises both.

## Delivery reports

- Partners send `deliver_sm` with a receipt (`id:… stat:DELIVRD err:…`) or the TLV fields
  (`receipted_message_id`, `message_state`). Both are read.
- A report can arrive **before** the submit response, **twice**, or **days late**. Reports are matched by partner +
  partner message id; an early report waits briefly for its submit response; duplicates are ignored.
- Partner states map to ours: delivered, undeliverable, expired, rejected, unknown, with the partner's error code kept
  for the console and a plain meaning for the customer.

## Inbound messages (replies, MO)

`deliver_sm` that is not a receipt is an inbound message. It is matched to a business by the number or short code it
was sent to, checked for opt-out words (STOP and the like), stored, and passed to the business (SMPP bind or webhook,
later the Inbox). Phase 1 stores them; the inbox and two-way flows come later (needs a short code or long numbers).

## Partner balance and health

Where a partner offers a balance check, the gateway reads it hourly and alerts when it runs low. Health (binds up,
window use, errors, throttling, report rate) is recorded per minute for the console.

## Testing partners

A fake partner (SMSC simulator) in the test suite can accept, throttle, refuse, go silent, report late, report twice,
or never report, so every path above has a test before a real partner is connected.
