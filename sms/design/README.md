# SMS gateway design

How our own SMS gateway works, end to end. This is the design the code follows; a change to how something works
updates the file here in the same pull request.

| File | What it covers |
| --- | --- |
| [architecture.md](architecture.md) | The parts, how a message flows, where each rule is checked, what runs where |
| [queuing.md](queuing.md) | Lanes, limits, scheduling, batch release, expiry, pause, back-pressure |
| [routing-and-failover.md](routing-and-failover.md) | Choosing a partner, ordered lists, quality scores, failover, re-send, demotion |
| [partner-connections.md](partner-connections.md) | Binding out to partners over SMPP and HTTP, windows, reports, inbound messages |
| [data-model.md](data-model.md) | The `messaging` schema: tables, security, retention, the gateway's database role |
| [money.md](money.md) | Prices, charging at acceptance, currencies, the credit ledger, reconciliation |
| [http-api.md](http-api.md) | The customer HTTP API: keys, endpoints, status codes, reports to webhooks |
| [admin-controls.md](admin-controls.md) | What the super admin and the Marketing admin can do (no screens yet: server actions only) |
| [lessons-from-current-platform.md](lessons-from-current-platform.md) | What we learned from the SMS platform we use today, and what we do differently |
| [build-plan.md](build-plan.md) | The order we build in, and what is done |

The research behind this design (full report, screens, notes about the current platform) is kept in the project
files, not here, because this repository is public.

## Decisions this design rests on (owner, 11 Dec 2026)

- Our own engine with both an SMPP server and an HTTP API, written in Kotlin on jSMPP.
- Nigeria first. We hold a licence; traffic for other countries goes out through partners in those countries, so the
  gateway is multi-currency.
- Charge at acceptance, no automatic refunds; manual refunds by the super admin are audited. DND numbers are skipped
  before acceptance, so they are never charged.
- No approval step before sending; the per-network breakdown with counts and cost is shown before Send.
- No sub-accounts in phase 1. No OTP product of our own (customers may send their own codes).
- Same Supabase database. Message text kept 90 days, the rest 2 years.
- Hosting under $10 a month: the lean option (one small server, snapshot standby) unless the owner picks otherwise.
