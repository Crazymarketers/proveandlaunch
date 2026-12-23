# Admin controls

The console screens are built (14 Dec 2026, `app/console/sms`: Overview, Partners, Routes & prices, Sender IDs, Replies by
country); the Marketing department screens come next. These are the server actions in `products/messaging/messaging` that the
screens call. Each checks its permission on the server and writes an audit entry in the same transaction.

## Super admin (console, permission `platform.sms.manage`)

| Area | Actions |
| --- | --- |
| Partners | Add, edit, pause/resume, set binds, TPS and window, store credentials (shown masked), test the bind |
| Routes | Set the ordered partner list per country + network + class; business overrides; route tester |
| Prices | Publish a rate card (sell, µcr) and partner price list (cost) from a date; FX rates |
| Rules | Content rules (spam: charge and never send / block / hold / warn; Console → Spam words, migration 0093), protected sender IDs, promo hours, DND list refresh date |
| Businesses | Turn SMS on, set rates and limits per business, approve sender IDs, pause/resume a business |
| Logins | Make an SMPP login for a business (password shown once), reset, lock/unlock, set IP ranges |
| Traffic | Live counts, held messages (release or refuse), retry or move selected failed messages to another route |
| Money | Manual refund with a reason, daily reconciliation results, margin by partner/network/country |
| Emergency | Global stop, pause a partner, pause a route |

## Business (Marketing department, permissions `sms.send`, `sms.manage`)

| Area | Actions |
| --- | --- |
| Sending | Estimate (parts, per-network breakdown, cost, skipped numbers and why), send now, schedule, stop a campaign |
| Lists | Upload numbers (up to 1M), record where consent came from, opt-outs |
| Sender IDs | Request a sender name for a country |
| Developers | Make and revoke API keys (shown once), see the SMPP login details the super admin made, webhook URL and secret |
| Reports | Messages by status, network, campaign and day; search by number or id; export |
| Credits | Balance, SMS usage, prices in their currency |

Rules that never bend: nobody approves their own sender ID; a business never sees partner names, costs or routes;
the super admin reads message text only through an audited action with a reason.
