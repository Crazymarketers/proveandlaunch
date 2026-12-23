# 0002: Per-person services

> Replaced in part by [0007](0007-switches-at-every-level.md) (22 Dec 2026): a service outside someone's role now gives
> them that department's job as well.

**Date:** 2026-12-20 · **Status:** accepted (owner's request: "everything should be determined by the admin") · **Migration:** `0090_user_services.sql`

## Context
A business's products (Prove, Launch, Run, the SMS add-on) are set by the platform for the whole business, and each
person's role decides their department. The owner had no way to say "this rep sells but doesn't call" or "this
marketing lead does research only". The owner asked to decide, person by person, which services each one gets, so that
a person sees only what they were given.

## Decision
- Six services: Sales, Calls (`voice`), Texting (`sms`), Research, Marketing, AI agents (`platform/identity/services.ts`).
  They are finer than products (Research and Marketing are both Prove; Sales and Calls are both Launch).
- Stored per person on `identity.users.services`. **Null means no limit**, so everyone who existed keeps what they had.
- **Services only take access away.** Business products, then role, then services. A service never widens a role,
  because the database's row-level rules are role-based (0072); letting services add departments would need those
  rules redone. Whether one person should be able to hold two departments (for example sales and research) was put to
  the owner as a separate choice.
- Only an owner sets them, for people in their business, never for themselves; owners always have everything. The
  database enforces the same (`identity.guard_services`).
- Checked on the server in `can()` (per permission) and in the request guard (per path), like products.

## Consequences
- New permission `calls.make` (placing a call), so Calls can be switched separately from the rest of sales.
- Every new permission must name its services in `PERMISSION_SERVICES` (the type makes this a compile error).
- Seeing past work is unchanged: a rep without Calls still sees calls already on their leads.
- Placing a call is refused in every path: the browser phone (`products/launch/sales/calls.ts`) and the rep's own RingCentral
  (`placeCall` and the `callLead` action) both check `calls.make`.
- With Calls off, a person still plays recordings and reads transcripts of their own past calls (`/api/calls` belongs to
  Sales). That is deliberate: switching a service off stops new work, it doesn't hide records.
- Changing someone's role resets their services to "no limit" (recorded on the role change's audit line), because the
  new role offers different services. The owner can limit them again on the same page.
- When the agents' SMS tool is connected, it must check the Texting service as well as AI agents.
