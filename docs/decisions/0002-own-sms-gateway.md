# 0002: Our own SMS gateway, starting with the SMPP server

**Date:** 2026-12-12 · **Status:** accepted (owner, 2026-12-11 22:53 UTC "Please go ahead"; 2026-12-12 17:51 UTC "first - let us build the SMPP server") · **Migration:** none in this step

## Context
Businesses send bulk SMS from software that speaks SMPP, and our own customers already use a white-label panel for it.
The owner wants our own gateway, "Twilio-level", inside Marketing: our own SMPP server and HTTP API for customers,
SMPP binds out to licensed partners, delivery reports and replies back. Research and screens:
`/mnt/project-files/sms-gateway/` (report, gap checklist, use cases, 34 screens, walkthrough of the current platform).

## Decision
- **Own engine, not Jasmin or Kannel.** Kotlin on Java 21 with jSMPP 3.0.2 (Apache-2.0) for the protocol only. Every
  rule (logins, limits, content, DND, charging, lanes) is our code, tested, in `services/sms-gateway`.
- **A separate long-running service**, because Cloudflare Workers can't hold SMPP's TCP connections. Lean hosting
  target under $10 a month (one small server with a snapshot standby) is still the owner's open choice.
- **Charge at acceptance, no automatic refunds** (owner, 2026-12-11). Everything that can refuse a message (sender,
  number, price, blocked words, DND for marketing, queue room, credit) runs before the charge, so a refused message is
  never charged. A super admin may refund by hand, with an audit entry.
- **Priority lanes** OTP, then transactional, then marketing. Marketing only 08:00–20:00 in Nigeria, held until 08:00.
- **Multi-currency**: prices per currency, charged in the business's billing currency.
- **SMPP logins**: Argon2id hashes in the app's format, required IP allow-list (SMPP passwords are 8 characters at
  most), lockout, connection caps, optional TLS 1.2/1.3. Every login failure gets the same answer.
- **Built in steps**, each its own pull request: (1) SMPP server with in-memory stores, development mode only;
  (2) Postgres `messaging` schema with RLS and durable acceptance, console screens for SMPP logins; (3) routes out with
  failover; (4) HTTP API on the same acceptance rules.

## Consequences
- Until step 2 the server refuses to start outside `SMSGW_MODE=dev`, and nothing it accepts is kept across a restart.
- The gateway must book charges through the platform ledger's exported function, never its own balance (step 2).
- Open with the owner: refunds (today's platform refunds 70% on some packages), a reseller tier, voice, a shortcode for
  replies, Paystack top-ups, test SIMs, lean versus standard hosting.
