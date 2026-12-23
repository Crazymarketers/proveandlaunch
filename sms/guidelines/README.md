# SMS rules

These rules apply to every change under `sms/`, to `products/messaging/messaging/`, to the `messaging` schema migrations and,
later, to the SMS screens. They add to `docs/products/shared-rules.md` and the Marketing guidelines; where two rules
differ, the stricter one wins. Read the file for each area your change touches before you start, and run its checklist
before you say the change is done.

| File | Covers | Read it when |
| --- | --- | --- |
| [security.md](security.md) | Logins, keys, untrusted input, abuse, secrets, data access | Always |
| [build-quality.md](build-quality.md) | How the code is built: structure, tests first, performance, dependencies | Always |
| [testing.md](testing.md) | What to test and how: unit, SMPP end to end, fake partners, load, chaos | Always |
| [bug-review.md](bug-review.md) | How to look for bugs before merging, and how to handle one found later | Before every pull request |
| [documentation.md](documentation.md) | Code comments, READMEs, customer docs, status codes, history | Always |
| [compliance.md](compliance.md) | Nigerian rules (NCC, DND, sender IDs, promo hours), consent, opt-out, other countries | Anything that decides who gets a message, when, or from whom |
| [billing.md](billing.md) | Prices, charging, currencies, refunds, reconciliation | Anything that touches money |
| [data-and-privacy.md](data-and-privacy.md) | Storage, encryption, fingerprints, retention, backups, who may see what | Anything that stores or shows numbers or text |
| [reliability.md](reliability.md) | Never losing a message, failover, monitoring, alerts, cost limits, running it | Anything in the sending path or hosting |
| [design-quality.md](design-quality.md) | How SMS screens look (when we build them) | Screens and visual changes |
| [ux.md](ux.md) | How SMS feels to use: flows, wording, errors, the five states | Screens, API responses, error messages |

## The order of work for any SMS change

1. Read the design for the part you are changing (`sms/design/`). If the change alters the design, update the design
   in the same pull request.
2. Write the failing tests first (`testing.md`).
3. Build it (`build-quality.md`, `security.md`, plus the area files).
4. Run every check: `cd sms/gateway && ./gradlew test`, and for app changes `npm run lint`, `npm run typecheck`,
   `npm test`.
5. Review for bugs (`bug-review.md`) and security. For changes to logins, keys, money, routing or data, run the
   `security-officer` agent and record findings in `docs/findings.md`.
6. Update the docs (`documentation.md`), including the Marketing History table and the design.
