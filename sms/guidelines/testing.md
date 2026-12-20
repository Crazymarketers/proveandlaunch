# Testing

What to test and how. Every bug fix comes with a test that would have caught it.

## Layers

| Layer | What | Where |
| --- | --- | --- |
| Unit | Encoding, part counts, numbers, networks, content rules, token buckets, prices, routing choice | `sms/gateway/src/test/...` |
| SMPP end to end | A real jSMPP client binds over TCP and TLS, submits, gets reports | `smpp/SmppServerTest` |
| Fake partners | An in-process SMPP partner (SMSC simulator) that can accept, throttle, reject, go silent, send reports late, duplicate or never | `sms/gateway/src/test/.../partner/` |
| Database | `messaging` schema: RLS isolation between businesses, permissions, audit rows, ledger charges | `tests/db/` (vitest, local Postgres) |
| HTTP API | Keys, idempotency, rate limits, the same status meanings as SMPP | gateway tests + app tests |
| Load | Sustained and burst submits against the lean heap; memory stays flat | manual script, results in the pull request |
| Chaos | Kill a partner mid-send, drop the database, restart the gateway: no message lost or sent twice | fake partner + restart tests |

## Rules

1. **Isolation and permission tests first.** A business can never read, send as, or be charged for another business.
2. **Test the edges, not just the middle**: exactly 160 / 161 GSM-7 characters, 70 / 71 UCS-2, escape characters
   at a part boundary, the largest allowed PDU, one byte over, a zero-length message, a number with and without the
   country code, every Nigerian prefix.
3. **Money tests are exact.** Use integer minor units and assert the exact amount, currency and ledger entry.
4. **Time is injected.** Use `FakeClock`; no test sleeps to wait for a timer except the real-socket tests, which use
   short timeouts and poll.
5. **No flaky tests.** A test that fails once in a hundred runs is a bug. Run new socket tests at least three times
   in a row before merging.
6. **No real partners or real numbers in tests.** Use the fake partner and numbers from the reserved test ranges.

## Commands

```bash
cd sms/gateway && ./gradlew test     # gateway
npm test                             # app, needs local Postgres 16 + pgvector (tests/README.md)
```
