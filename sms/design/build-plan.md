# Build plan

One step at a time; each step has its tests, a security review and its docs before the next starts. Screens come last
(owner, 13 Dec 2026: not now).

| Step | What | Status |
| --- | --- | --- |
| 1 | SMPP server: binds, Argon2id logins, IP allow-lists, lock-outs, safe PDU reading, TLS, acceptance rules in memory, lanes, dev-mode loopback sending | Done (PR 99) |
| 2 | SMS folder, rules and this design | Done (PR 99) |
| 3 | Database: `messaging` schema with RLS, gateway role and `gw_*` functions, charging through the ledger with µcr carry, SMPP logins and API keys made from the console (server actions, no screens) | Done (PR 99) |
| 4 | Gateway uses the database: logins, prices and rules loaded from it, accepted messages saved and charged, queue rebuilt on restart | Done (PR 99) |
| 5 | Sending out: SMPP client binds to partners, windows and rates, route table, failover, delivery reports back to customers | Done (PR 99); replies, automatic demotion and the transactional re-send landed with step 8 |
| 6 | HTTP API: keys, endpoints, idempotency, webhooks for reports | Done, webhooks included (reviews S-052 to S-064 fixed; S-054 owes a reverse proxy at hosting) |
| 7 | Campaign feeder from the web app, scheduled release, promo hours | Done (PR 99): drafts, numbers (opt-outs left out, consent confirmed), per-network breakdown, start/pause/stop, per-business limits, fair feeding, held texts reviewed once. Review S-065 to S-076: S-065 kept as the owner's decision (no approval step); S-067 (who may send transactional campaigns) waits for the owner |
| 8 | Health, alerts, reconciliation, archive to R2 | Done: daily money check with alerts and settlements done (review S-077 to S-080 fixed); partner health per hour and down, unreported and silent alerts done (review S-081 to S-086, S-084 partly); replies from phones stored, matched and STOP honoured (review S-087 to S-093, S-090 to S-092 partly); monthly archive to R2 with resume and a 2-year backstop (review S-094 to S-101, S-098 to S-100 partly). automatic demotion of weak partners, judged against peers on the same networks, one an hour at most, with a 5% marketing trickle (review S-102 to S-106, S-102 and S-104 to S-106 partly). one re-send of quiet OTP and transactional messages through another partner, with a switch and hourly cap (review S-107 to S-114, S-109 and S-112 to S-114 partly). Step 8 done |
| 9 | Screens (console SMS gateway, Marketing SMS tabs) from the approved mockups | When the owner says |
| 10 | Lessons from today's platform, no screens: plain meanings for error codes, retrying failed messages with a cost preview, failure-burst alerts per route, shared price plans | In progress (owner, 13 Dec: "build the next thing"): error meanings done; retrying failed messages as sealed drafts (grouped by sender, class and text, count and cost shown before Send, each message once) done; failure-burst alerts per route and a daily failure summary done (review S-115 to S-123, S-119 partly); shared price plans with per-business overrides done (review S-124 to S-128, S-126 partly). Step 10 done; plans set prices only (routes per plan are a later step if wanted) |

Before going live: TLS required on customer binds (finding S-020), real partner credentials and IP allow-listing,
sender ID registration, test SIMs, and a fresh backup with a passed restore check before migration 0083 is applied.
