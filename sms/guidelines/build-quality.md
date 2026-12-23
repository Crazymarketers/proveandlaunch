# Build quality

How SMS code is built. Adds to section 7 of `docs/products/shared-rules.md`.

## Structure

1. **Two homes, one boundary.** The gateway (`sms/gateway`, Kotlin) speaks SMPP and HTTP to customers and partners.
   The app module (`products/messaging/messaging`, TypeScript) owns the `messaging` schema, the console actions and anything the
   web app shows. The gateway never imports app code; they share the database through the `messaging` schema and
   documented functions only.
2. **One acceptance path.** Every message, whatever door it came in by (SMPP bind, HTTP API, web composer, campaign),
   goes through the same `AcceptPipeline`. A second path that skips a check is a bug.
3. **Ports for partners.** Every outside SMS partner sits behind `MessageSender` (outbound) and a report/inbound
   handler. Partner-specific code lives in one adapter per partner type (SMPP, HTTP), never in routing or billing.
4. **Pure where possible.** Text encoding, part counting, number parsing, routing choice, pricing and content checks
   are pure functions with no I/O, so they are fast to test and safe to reuse.
5. **Small files, one job each.** If a file needs a table of contents, split it.

## Tests first

Write the failing test, then the code (`testing.md`). A pull request without tests for its new behaviour is not done.

## Performance and cost

- Hot path (accept, queue, send) does no blocking database call per message. Writes are batched; reads are cached
  with a bounded size and a short life.
- Every buffer, queue, map and cache has a hard upper bound and a test that hits it. Nothing grows with traffic
  without a cap.
- Measure before optimising: a load test result before and after, recorded in the pull request.
- Target the lean host: the gateway runs inside a 256 MB heap. A change that needs more says why.

## Concurrency

- Use platform threads for jSMPP work (virtual threads pin carriers inside jSMPP's synchronized code).
- Shared state is either confined to one thread or guarded; prefer `java.util.concurrent` types over hand locking.
- Every outside call has a timeout. Every retry has a cap and backoff.

## Dependencies

- Add a library only when the platform can't reasonably do the job itself. Pin the exact version, check the licence,
  and record it in `docs/engine-licenses.md`.
- jSMPP is used for the protocol only. Our own code owns sockets, limits, authentication and reading PDUs safely
  (`BoundedPduReader`, own accept loop).

## Configuration

Twelve-Factor: settings come from `SMSGW_*` environment variables, listed in `sms/gateway/.env.example` with safe
defaults. Secrets never go in the repo or in logs.

## Checklist

- [ ] One acceptance path; no new path skips a check
- [ ] Every new buffer/map/queue has a cap and a test that hits it
- [ ] Every outside call has a timeout; every retry a cap
- [ ] No blocking DB call per message on the hot path
- [ ] New dependency pinned, licence recorded
- [ ] `./gradlew test` (and app checks if touched) pass
