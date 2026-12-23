# SMS

Our own SMS gateway: businesses send through us over SMPP or an HTTP API, we check every message against the rules,
charge at acceptance, queue it by priority and send it through licensed partners with failover. It belongs to the
**Marketing** product (SMS first, email later).

| Folder | What is in it |
| --- | --- |
| [`guidelines/`](guidelines/README.md) | The rules every SMS change follows: security, build quality, design quality, UX, documentation, bug review, testing, compliance, data and privacy, reliability, billing |
| [`design/`](design/README.md) | How the gateway works: architecture, queuing, routing and failover, partner connections, data model, HTTP API, lessons from the platform we use today, build plan |
| [`gateway/`](gateway/README.md) | The gateway service (Kotlin on Java 21, jSMPP): SMPP server, acceptance rules, queue, routes out |

Code that runs inside the web app stays where the app expects it, and follows these rules too:

| Where | What |
| --- | --- |
| `shared/db/migrations/0085_messaging.sql` onwards | The `messaging` schema (row-level security) |
| `products/messaging/messaging/` | The app side: SMPP logins and API keys, prices, rules, message search, charging through the ledger |
| `docs/decisions/0002-own-sms-gateway.md` | The decision record |

The full research (industry, SMPP, Africa rules, the interface study and the walkthrough of the platform we use today)
is in the project files under `sms-gateway/`. This repository is public, so only the general lessons are copied here,
never figures, customers or partner details from our current platform.
