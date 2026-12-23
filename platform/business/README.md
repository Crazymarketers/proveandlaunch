# business

What an owner does with their own business: finish sign-up (onboarding), manage the team, settings and branding,
change plan and start Stripe checkouts. Commands check permission on the server and audit in the same transaction.

## Public surface

Other modules import business from `index.ts` (white label, settings, sign-up options). The owner screens' commands, overview and sign-up are for pages only, because they read admin, billing, identity and sales. Checked by `tests/architecture/module-front-doors.test.ts`.

| File | Purpose |
| --- | --- |
| `commands.ts` | Owner commands: invite / create login / remove / restore members, change roles, choose each person's services, reset access, settings, MFA rule, data and activity export, closing request, plan change, checkout and billing portal |
| `overview.ts` | Read models for the owner screens (dashboard, team, member, billing, plans, credits, settings, activity) |
| `signup.ts` | Onboarding after a verified sign-up: creates the business, owner, settings and billing account in one transaction |
| `settings.ts` | The module's own table: branding |
| `options.ts` | Choices exactly as drawn on the screens |

## Tables (`business` schema)

`settings` (logo text, accent colour, how long recordings are kept). Profile fields live on `identity.tenants`
and are changed through `identity/directory.ts`.

## Events

Publishes `business.signed_up`, `business.updated`, `business.closing_requested`, `settings.changed`, `plan.changed`,
`user.invited`, `user.joined`, `user.role_changed`, `user.removed`, `user.restored`, `user.invite_withdrawn`,
`user.access_reset`, `user.services_changed`. Consumes none.

## Each person's services and work (2026-12-20)

- `setServices` (team.manage): the owner switches Sales, Calls, Texting, Research, Marketing and AI agents per person.
  Rules and enforcement live in `identity/services.ts` (migration 0090). A role change resets the person to no limit.
- `activity()` covers every business role (managers, co-admins, research and front desk were missing before), and
  narrows to one person (`who`) and a period (`days`) in SQL. `personWork()` counts one person's calls, texts, emails,
  meetings, research runs and other actions over 30 days for Team → person (index `audit_log_tenant_actor_at`, 0090).
- `exportActivity` (business.settings) downloads Activity as formula-safe CSV, at most 5,000 rows, audited as
  `activity.exported`. Texts sent from the SMS area have their own log with export (`/sms/reports`, SMS screens work).

## Branded app (white-label, migration 0068)

`white-label.ts` reads and writes `business.branding`: app name, two colours, logo (PNG, JPEG or WebP checked from
its bytes, 100 KB at most, never SVG), custom domain and the Powered by line. The owner sets name, colours and logo
(`saveAppLook`, `uploadAppLogo`, `removeAppLogo`); a database trigger stops anyone but the platform setting the domain,
its status or the Powered by line. `brandForHost()` answers only for a live domain of an active business.
`shellBrand()` turns a brand into what the shells draw; text colours are picked for contrast (`textOn`).
`requestProduct` (Billing) asks the platform to switch on another product and publishes `product.requested`.

## Access

`team.manage`, `business.settings` and `billing.manage` are owner only. Writes are refused while the account is
read-only for an unpaid invoice (`billing/standing.ts`), except billing itself.

Tests: `platform/tests/business/`.
