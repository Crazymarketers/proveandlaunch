# Billing

Adds to section 3 of `docs/products/shared-rules.md`. Decided by the owner on 11 Dec 2026.

1. **One ledger.** SMS uses the platform credit ledger (`platform/billing/ledger.ts`, operation `sms`). The gateway
   never keeps its own balance as the truth; it may keep a short-lived cache that is reconciled with the ledger.
2. **Charge at acceptance.** A message is charged when we accept it (we answer the customer with a message id). No
   automatic refunds, including failed or expired messages. The super admin may refund manually; each refund writes
   an audit entry with a reason.
3. **Never charge for what we skip.** DND-skipped, opted-out and refused messages are not accepted, so not charged.
4. **Charge per part.** The price is per message part, per destination network, per class, from the published price
   list. Never from numbers in code.
5. **Multi-currency.** Partner costs are in the partner's currency; each business is billed in its billing currency;
   sell prices are per currency. Every message stores the buy price, sell price, both currencies and the dated FX rate
   used, so margin can be checked later.
6. **Money is integers.** Minor units with a currency code. No floating point anywhere money is computed.
7. **No credit, no send.** If the balance (minus holds) can't cover the whole batch, the batch is refused before
   acceptance with a plain reason (`0x403` over SMPP).
8. **Reconcile.** Daily: our accepted count and charges vs the ledger; monthly: our sent count and cost vs each
   partner's invoice. Differences raise an alert.
9. **Price changes are dated.** A new price list starts at a set time; messages already accepted keep their price.

Later (not now, recorded as backlog): reseller price tiers, top-up bonuses, partial refunds by percentage.
