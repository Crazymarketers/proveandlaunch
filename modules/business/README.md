# business

What an owner does with their own business: finish sign-up (onboarding), manage the team, settings and branding,
change plan and start Stripe checkouts. Commands check permission on the server and audit in the same transaction.

## Public surface

| File | Purpose |
| --- | --- |
| `commands.ts` | Owner commands: invite / create login / remove / restore members, change roles, reset access, settings, MFA rule, data export, closing request, plan change, checkout and billing portal |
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
`user.access_reset`. Consumes none.

## Access

`team.manage`, `business.settings` and `billing.manage` are owner only. Writes are refused while the account is
read-only for an unpaid invoice (`billing/standing.ts`), except billing itself.

Tests: `tests/business/`.
