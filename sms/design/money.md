# Money

## The rule

Charge when we accept a message, from the platform's one credit ledger. No automatic refunds. DND, opted-out and refused
messages are not accepted, so never charged. The super admin can refund by hand, with a reason, audited.

## Prices are in micro-credits

The platform wallet is in credits (`billing.credit_ledger`, whole credits). One SMS part to Nigeria costs a small
fraction of a credit, so SMS prices are kept in **micro-credits** (1 credit = 1,000,000 µcr):

- `rate_cards` hold the sell price per part, per country + network + class, in µcr, from a start date.
- Each accepted message stores the exact µcr charged.
- Each business has a `charge_carry` (µcr not yet written to the ledger). On acceptance, the batch's µcr is added to
  the carry; every whole credit in the carry is written to the ledger as one `usage` line (op `sms`, units = parts),
  and the remainder stays in the carry. Charge and save happen in the same transaction.
- The balance check is: ledger balance − carry ≥ price of the batch. So a business can never send more than it has,
  and the ledger stays in whole credits with exact totals over time.

## Currencies

- **Partner costs** are in the partner's currency (`partner_prices`), because partners bill us that way.
- **Business prices** are in credits; a business sees them in its billing currency using the credit's price in that
  currency and a dated FX rate (`fx_rates`).
- Every message stores: µcr charged, partner cost in minor units and its currency, and the FX rate date used, so the
  margin per message, partner, network and country can be checked later even after prices change.
- Money is always integers (µcr, minor units). No floating point anywhere money is computed.

## Cost-plus prices (buying price + markup per route partner)

Decided by the owner on 13 Dec 2026: a route has a buying price and a markup for each of its 2 or 3 failover partners,
and more partners can be added (up to 10).

- `routes.markup_pct[]` and `routes.markup_ucr[]` hold one markup per partner, in route order: a percent of that
  partner's buying price plus a fixed µcr amount. Never negative, so a cost-plus price is never below cost.
- `messaging.credit_value` says what one credit is worth to us in one currency (set it to what a credit nets after card
  fees). `fx_rates` turns a partner's currency into it; only a rate from the last 7 days counts.
- `messaging.markup_price()` prices every partner on the route that can carry (active or demoted, never paused) at its
  buying price plus its own markup, and charges the highest of those. We charge at acceptance with no refunds and the
  gateway may fail over or trickle to a demoted partner, so the charge always covers whichever partner carries
  (finding S-129). If any of those partners has no buying price or no recent rate, the route has no cost-plus price and
  the next level applies. A cost-plus price of 0 is no price (S-130).
- Levels, first match wins: the business's own price → its plan's → the cost-plus price of its route (its own route
  before the platform's) → the platform's list price. No match: the message is refused, never sent free.
- The console's route price view (`routePrices`) shows each partner's sell price and what we keep if a message charged
  today is carried by it. A wrong exchange rate is corrected by saving the day's rate again (the newest counts); a move
  of more than 20% needs a confirmation. Changing the credit value moves every cost-plus price at once.

## Price changes

A new rate card starts at a set time. Messages accepted before it keep their price. Campaigns show the price at the
time of sending; a campaign scheduled across a price change shows both.

## Reconciliation

| When | Check | On a difference |
| --- | --- | --- |
| Daily | Sum of µcr on accepted messages = ledger SMS usage + change in carry | Alert, no automatic fix |
| Daily | Messages sent per partner (ours) vs partner's own count where available | Alert |
| Monthly | Our cost per partner vs the partner's invoice | Report for the super admin |

Built (step 8, 13 Dec 2026): the daily check. Gateway charges are their own ledger operation (`sms_gateway`, shown to
the business as "SMS messages"), so Sales texts never mix in. `messaging.sms_money_check()` runs once a UTC day from the
scheduled jobs (system context only); each business whose message prices don't equal its gateway charges plus the
carried fraction gets one high alert, repeated only if the amount changes. The super admin settles a difference they
have looked into with `settleSmsMoney` (audited, never edited); the check subtracts it. Partner counts and invoices are
not built yet.

## Skipped numbers (migration 0094)

A checked business's text to a number on the unreachable list is never sent. The super admin chooses per business:
charged at the normal price (the partner fee is saved by us), or free, with the price it would have cost kept in
`messages.waived_ucr` so the saving can be shown exactly (`reach_savings`). Free skips need no credit; a spam text is
never free and never skipped.

## Later (backlog, not built now)

Reseller price tiers, top-up bonuses, partial refunds by a set percentage, and not charging for DND failures that
slip through (numbers that become DND after our list was refreshed).
