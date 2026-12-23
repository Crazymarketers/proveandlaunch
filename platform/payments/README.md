# payments

Part of **Launch** (see `docs/products/launch/GUIDELINES.md`).

A business connects its **own** Stripe account (Stripe Connect: the business owns the account, its dashboard and its
money; Stripe sets its fees) and its team invoices customers for the business's products from a lead. This is the
business getting paid by its customers. The platform getting paid by the business is `platform/billing`; the two never
share a client, a key or a table, so a mistake in one can't move money in the other.

## Why it is separate from billing

- Different money: billing is our revenue; payments is the business's revenue, which never passes through us.
- Different Stripe client: `stripe.ts` builds a Connect client (`connect()`), and billing has its own (`platform/billing/stripe.ts`).
- Different webhook: `app/api/stripe/connect/` verifies Connect events with its own signing secret.

## Files

| File | What it does |
| --- | --- |
| `index.ts` | Connect onboarding (`startConnect`, `refreshAccount`, `disconnect`), products (`products`, `saveProduct`, `setProductActive`), invoices (`sendInvoice`, `voidInvoice`, `invoicesForLead`, `monthSummary`) and Connect webhook handling (`handleConnectEvent`) |
| `stripe.ts` | The Connect client with timeouts, retries and a guard; `PaymentsDown` when Stripe doesn't answer; webhook signature check |

## Tables (`payments` schema, migration 0047)

`accounts`, `customers`, `products`, `invoices`, `stripe_events` (webhook de-duplication, so a repeated event changes
nothing). Every table has `tenant_id`, forced row-level security and the support-access gate (0053). Card and bank
details are never stored: they stay with Stripe.

## Permissions

`payments.manage` (owner): connect Stripe, manage products. `payments.invoice` (owner, sales co-admin, sales manager,
sales): send and void invoices from a lead. Both need the Launch product. Checked here on the server and again by RLS.

## Events published

`payments.account_changed`, `payments.invoice_sent`, `payments.invoice_paid`, `payments.invoice_failed`,
`payments.invoice_voided`. Ids and amounts only.

## Rules

- Sales screens never name the payment provider; the owner's settings do, because it is the business's own account.
- Every change is audited in the same transaction.
- Stripe is in test mode until go-live (`docs/integration-rulebook.md`).

## Tests

`platform/tests/payments/payments.test.ts`, `platform/tests/payments/screens.test.tsx`.
