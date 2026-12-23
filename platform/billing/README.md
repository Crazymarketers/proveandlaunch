# billing

Money: the platform's Stripe account (one adapter, test mode until go-live), each business's billing account,
invoices and checkouts, the credit ledger, payment standing (active, grace, read-only) and receipts.

## Public surface

Other modules import billing from `index.ts` (ledger, standing, accounts, AI cap, gateways, resellers, wallet, Stripe). `receipts.ts` is left off on purpose: loading it registers the receipt email consumer, which only the job runner should do. Checked by `tests/architecture/module-front-doors.test.ts`.

| File | Purpose |
| --- | --- |
| `stripe.ts` | The only Stripe adapter. Key from `STRIPE_SECRET_KEY` on the server; with no key billing says "not connected" and nothing is faked |
| `accounts.ts` | Billing accounts, invoices and checkout sessions |
| `ai-cap.ts` | The owner's monthly AI cap (`accounts.ai_monthly_cap`, null = none): this month's AI draft use and whether a draft still fits. The ai module asks it before charging |
| `ledger.ts` | Credit balances, ledger entries (purchases, usage, refunds, adjustments) and usage reports, called by other modules in their own transaction |
| `standing.ts` | Whether a business may do new work after a failed payment (`assertWritable`, `PAYMENT_GRACE_DAYS`) |
| `receipts.ts` | Emails a receipt to each owner when an invoice is paid (once per invoice and owner) |
| `gateways.ts` | SMS wallet payment partners (BetaSMS spec phase 2): one adapter each for Paystack and Flutterwave hosted checkout (we never see a card, PIN or code), test keys only until go-live, 15 s timeout, checkout host pinned, webhook signature check |
| `resellers.ts` | SMS resellers (migration 0097, decision 0003): reseller rows, customers, unit transfers and take-backs, credit given on credit and payments, the sign-up join, the console's Resellers page and the monthly fee by SMS traffic |
| `wallet.ts` | SMS wallet (migration 0096): top-ups (credits fixed when the page opens, added once when the partner confirms the exact amount, late payments still credited, mismatches set aside), promo codes (once per business, total cap, automatic promos), referrals (share with a cap, held for the hold days then paid once by the scheduled job after one more check with the partner, 0105), reversed payments (`reverseTopupTx`: credits and bonus taken back, the referral reward cancelled or taken back), wallet settings changes that loosen a limit waiting for a second person (`looserSettings`, `requestSettings`, `decideSettings`), console credits with a second person (large or repeated), wallet settings and history; `creditsBoughtSince` counts credits bought in a window for the ID-check top-up limit (0098), and a late payment that would pass that limit is set aside as a mismatch |

## Tables (`billing` schema)

`accounts`, `invoices`, `checkout_sessions`, `credit_ledger`, `stripe_events` (webhook de-duplication).
SMS wallet (0096): `topups`, `promo_uses`, `referral_codes`, `referrals` (business, forced RLS; only the system or the
platform may record how a top-up ended); `wallet_settings`, `promo_codes`, `credit_requests` (platform only).
Wallet controls (0105): `referrals.state` (held, paid, cancelled, taken back), top-up status `reversed`,
`wallet_settings.referral_hold_days`, `wallet_settings_requests` (platform only; the `guard_wallet_settings` trigger
refuses a loosening from the app that no second person approved in the same transaction).
Resellers (0097): `resellers`, `reseller_fees` (business), `reseller_customers`, `reseller_transfers` (seen by both the
reseller and its customer), `reseller_fee_tiers` (platform only); definer functions `my_reseller`,
`my_reseller_customers`, `join_reseller`, `reseller_code_ok`, `reseller_transfer`, `reseller_settle`,
`reseller_set_limit`, `reseller_allow_top_up`, `can_self_topup`, `reseller_traffic`. Ledger kind `transfer`.
Definer functions: `my_wallet_rules`, `topup_tenant`, `record_referral`, `promo_for`, `claim_promo`, `reward_referral`
(the last two need the ledger's purchase line as proof the money arrived), `release_referral` (scheduled job only) and
`reverse_topup` (the platform, or the system inside the business when the partner reports a reversal).

## Events

Publishes `billing.card_updated`, `billing.payment_failed`, `billing.invoice_paid`, `billing.subscription_changed`,
`credits.purchased` (from the verified Stripe webhook, `app/api/stripe/webhook/route.ts`, and from a paid SMS wallet
top-up, with `currency` and `amountMinor`).
Consumes `billing.invoice_paid` (receipts).

## Access

Billing screens need `billing.manage` (owner). The webhook verifies Stripe's signature before anything is read and
acts as the system user inside the business it belongs to.

Wallet audit actions: `wallet.topup_started`, `wallet.topup_page_opened`, `wallet.topup_paid`, `wallet.topup_mismatch`,
`wallet.referral_rewarded` (in the referrer's log), `wallet.history_exported`, `wallet.settings_changed`,
`wallet.promo_created`, `wallet.promo_on|off`, `credits.approval_requested`, `credits.request_refused|cancelled`.
Reseller audit actions: `reseller.created|changed`, `reseller.customer_joined|added|removed`, `reseller.joined`,
`reseller.credits_moved|taken_back|received`, `reseller.owed_paid`, `reseller.owed_limit_set`,
`reseller.customers_top_up_set`, `reseller.fees_set`, `reseller.fee_charged`.
Console credits, wallet settings and new promos need the person's authenticator code (`confirmMyCode`); the undo
reverses one exact ledger line (`undoEntry`).

Tests: `platform/tests/billing/`, `products/messaging/tests/messaging/wallet.test.ts`.

## History

| Date | What | Why | PR |
| --- | --- | --- | --- |
| 2026-12-13 | One spend lock per business: `spendableBalance()` for every spend check (AI, lookups, signal search, research chat) and the SMS gateway's `billing.sms_balance_ucr` | Two charges at once could both spend the last credits (finding S-025) | 99 |
| 2026-12-21 | SMS wallet: Paystack/Flutterwave top-ups, promo codes, referrals, second person for large or repeated console credits, code on every money change (migration 0096) | BetaSMS spec phase 2; security review S-248 to S-259 | 115 |
| 2026-12-21 | SMS resellers: reseller and super reseller, customers by sign-up link or console, unit transfers, credit on credit, monthly fee by traffic (migration 0097) | BetaSMS spec phase 3; security review S-260 to S-272 | 115 |
| 2026-12-23 | Charges that were missed now check `spendableBalance()`; `tests/architecture/spend-check.test.ts` lists the three that can't yet (S-433) and fails on any new one |
