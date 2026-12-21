# 0003: SMS resellers

Date: 2026-12-21. Status: accepted (owner, 21 Dec 2026: "build everything" in the BetaSMS spec, resellers included,
reversing the 11 Dec choice of no sub-accounts in phase 1).

## Decision

A business can be made a **reseller** (or **super reseller**, whose customers may themselves be resellers) by the
super admin only. Its customers are ordinary businesses with their own tenant, data and row-level security; the
reseller relationship lives in `billing.reseller_customers` (migration 0097) and gives the reseller exactly this:

- each customer's name (as it signed up), credit balance, SMS credits used in 30 days, what it owes;
- moving units from the reseller's wallet to the customer, or back (never more than the reseller gave and the
  customer still holds above what it got any other way), with the owner's authenticator code;
- giving units on credit within a per-customer limit under a platform ceiling, and recording payments for them;
- whether its customers may also top up on the platform's page.

A reseller never sees a customer's messages, numbers, campaigns, people or other products' use. Customers join only
through the reseller's sign-up link (before buying anything) or by the super admin. Sign-up through a link switches
the SMS add-on on without the usual product request, because the reseller is a partner the super admin chose. The
owner confirmed this on 21 Dec 2026 (finding S-261): businesses that sign up through a reseller's link get SMS
"straight away", with no wait for the super admin's approval. Resellers pay a monthly fee by SMS traffic in bands the super admin
sets (spec rule XIV).

Since migration 0121 (21 Dec 2026, IND-024 G13) a reseller also sets its customers' price: a markup per country and
network on what it pays itself, for all its customers or one. The customer pays that, and the reseller earns the
difference, paid into its wallet within minutes (owner, 21 Dec: no holding period, instant access). Each level of a super reseller's tree earns its own part; all levels
together never earn more than the customer paid. The super admin's own price for a business still wins. Trees are at
most three levels deep and never loop. A reseller's support contact and branded look are shown to its customers.

## Why

The spec makes resellers central, and today's platform runs on them (27 resellers on one server). Keeping customers
as full businesses, rather than sub-accounts inside the reseller's tenant, keeps every existing isolation rule and
lets a customer leave its reseller without moving data.

## Undo

Migration 0097's header lists the undo. Ledger lines of kind `transfer` stay, so the ledger kind check keeps
`transfer` while any exist.
