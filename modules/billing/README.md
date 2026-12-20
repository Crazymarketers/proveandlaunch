# billing

Money: the platform's Stripe account (one adapter, test mode until go-live), each business's billing account,
invoices and checkouts, the credit ledger, payment standing (active, grace, read-only) and receipts.

## Public surface

| File | Purpose |
| --- | --- |
| `stripe.ts` | The only Stripe adapter. Key from `STRIPE_SECRET_KEY` on the server; with no key billing says "not connected" and nothing is faked |
| `accounts.ts` | Billing accounts, invoices and checkout sessions |
| `ai-cap.ts` | The owner's monthly AI cap (`accounts.ai_monthly_cap`, null = none): this month's AI draft use and whether a draft still fits. The ai module asks it before charging |
| `ledger.ts` | Credit balances, ledger entries (purchases, usage, refunds, adjustments) and usage reports, called by other modules in their own transaction |
| `standing.ts` | Whether a business may do new work after a failed payment (`assertWritable`, `PAYMENT_GRACE_DAYS`) |
| `receipts.ts` | Emails a receipt to each owner when an invoice is paid (once per invoice and owner) |

## Tables (`billing` schema)

`accounts`, `invoices`, `checkout_sessions`, `credit_ledger`, `stripe_events` (webhook de-duplication).

## Events

Publishes `billing.card_updated`, `billing.payment_failed`, `billing.invoice_paid`, `billing.subscription_changed`,
`credits.purchased` (from the verified Stripe webhook, `app/api/stripe/webhook/route.ts`).
Consumes `billing.invoice_paid` (receipts).

## Access

Billing screens need `billing.manage` (owner). The webhook verifies Stripe's signature before anything is read and
acts as the system user inside the business it belongs to.

Tests: `tests/billing/`.

## History

| Date | What | Why | PR |
| --- | --- | --- | --- |
| 2026-12-13 | One spend lock per business: `spendableBalance()` for every spend check (AI, lookups, signal search, research chat) and the SMS gateway's `billing.sms_balance_ucr` | Two charges at once could both spend the last credits (finding S-025) | 99 |
