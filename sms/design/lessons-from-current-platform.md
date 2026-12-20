# Lessons from the SMS platform we use today

The owner gave us read-only access to the white-label SMS panel the business uses today (super admin, reseller and
customer views). These are the lessons, written generally; names, figures and screenshots stay in the project files.

## What it does well, and we keep

1. **Packages**: one bundle per customer type that sets the route, DND handling, sender rules and price. We keep the
   idea as reusable **plans** that many businesses share, plus per-business overrides, instead of a copy per customer.
   Built (step 10d) for prices: `price_plans`, `tenant_price_plans` and plan lines in `rate_cards`; a business pays its
   own override, then its plan's price, then the platform's. Routes, DND handling and sender rules stay platform-wide
   or per business for now.
2. **Per-network failover routes** ("proxy" routes): an ordered fallback per network. Our route table does this, with
   quality scores and automatic demotion added.
3. **Blocked-word lists for both sender names and message text**, per network. We keep them, with block / hold / warn
   levels, normalised matching and a reason shown to the customer.
4. **A hold queue** where an admin can release or refuse held messages. We keep it.
5. **Routes split by class**, customer and network, with per-route batch sizes and thread counts. We keep classes and
   per-partner rates and windows.
6. **Three price levels** (cost, reseller, customer) and a surcharge. We keep cost vs sell; reseller tiers are backlog.
7. **Resellers** are central to how the business sells today (white-label, credit limits, impersonation). Phase 1 has
   no sub-accounts (owner's decision); the data model leaves room for them.
8. **Voice and OTP traffic** run on the same platform. OTP runs on our transactional lane; voice is out of scope.

## What goes wrong there, and what we do instead

| There | Here |
| --- | --- |
| Thousands of failed international messages sat in a queue with no alert | Alerts on failure bursts per route; automatic failover; a daily failure summary |
| Error codes shown raw | Plain meanings for every code, for customers and admins |
| No bulk fix for failed messages | Select failed messages, preview cost, retry or move them to another route. Built (step 10b): `retryFailedMessages` makes draft campaigns from failed, expired or unknown messages, leaving out codes where a retry can't help, opted-out people and texts past 90 days; routing picks a healthy partner when it is sent, so there is no separate "move". Retry drafts are sealed (only the original numbers, text unchanged), each message is retried once, and API or SMPP messages need sms.manage |
| Refunds as a fixed percentage of failures | No automatic refunds (owner's decision); manual refunds audited |
| API password sent in the URL | Bearer keys in a header only; only the hash stored |
| Upstream partner keys and passwords visible in plain text | Encrypted, masked, readable only by the gateway |
| An admin setting that injects JavaScript into pages | No such setting |
| A tool that dumps every customer's contacts to broadcast to them | Businesses' numbers are theirs; never used across businesses |
| Admins can read every customer's message text | Text only through an audited action with a reason |
| Filters edited as raw JSON | Typed fields with checks |
| One-click irreversible delete | Soft delete first; named confirmation; audit |
| Manual crediting from bank transfers | Card and bank top-ups through the payment provider (Paystack question open); manual credit only with audit |
| Support tickets left open | Out of scope for SMS; noted for the platform |

## Open questions for the owner (from that walkthrough)

Refunds as a percentage (today's platform does this; our decision is no refunds), reseller tiers, voice, a short code
for replies, Paystack for naira top-ups, test SIMs for real delivery checks, lean vs standard hosting.
