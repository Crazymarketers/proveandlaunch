# identity

Who someone is and what they may do. Owns businesses (tenants), users, sessions, sign-in, MFA, invitations,
password resets, self-serve sign-up and the role/permission rules. Every other module depends on it; it depends on none.

## Public surface

| File | What other code uses it for |
| --- | --- |
| `permissions.ts` | Roles, `can()`/`assertCan()` (the only permission checks), role-assignment rules |
| `directory.ts` | Read/write businesses, users, invitations and profiles from another module, in the caller's transaction |
| `sessions.ts` | Create, look up and revoke sessions (hashed tokens, 8 h absolute, 30 min idle) |
| `login.ts` | Sign-in with lockout, TOTP or recovery code, first-time MFA setup, forced password change |
| `two-step.ts` | Your own two-step status, and turning it off (current password + code, throttled, audited, other devices signed out, email notice) |
| `passwords.ts` | Argon2id (WASM) hashing and the new-password rules (12+ characters) |
| `totp.ts` | RFC 6238 codes and otpauth URLs |
| `invitations.ts`, `signup.ts`, `password-reset.ts`, `staff-logins.ts`, `first-admin.ts` | The account flows |
| `services.ts` | Each person's services (Sales, Calls, Texting, Research, Marketing, AI agents) and the checks `can()` and the guard use |
| `errors.ts` | `ForbiddenError`, `UnauthenticatedError` |

## Tables (`identity` schema)

`tenants`, `users`, `sessions`, `invitations`, `login_attempts`, `password_resets`, `recovery_codes`, `signups`.
Pre-login lookups go through `security definer` functions (for example `identity.login_lookup`, `identity.invitation_lookup`)
so the anonymous context never reads the tables directly.

## Products (entitlements, migration 0068)

`entitlements.ts` holds the products a business can have on: the three apps, Prove (research, "test ideas"), Launch
(sales) and Run (AI agents), plus the SMS add-on (migration 0076), stored in `identity.tenants.products`. SMS turns on
texting (`texting.send`, `texting.manage`: texts to leads and the carrier registration) inside Launch now and Run's
agents later. It has no screens, so it never counts as the one product a business needs, and it can only be on while
Launch or Run is (`smsHome()`; the console, product requests and create-a-business all refuse otherwise). A missing
`sms` key reads as off. Only the platform switches them (console, or approving an owner's request from
Billing, `identity.product_requests`). Two checks run on the server, and both fail closed:

- **Per permission:** `PERMISSION_PRODUCTS` names the products each permission needs. `can()` refuses a permission
  whose product is off, so every module's `assertCan()` refuses too. Every session-built actor carries `products`.
- **Per path:** `ROUTE_RULES` maps every page and API path to its products; `authorize()` refuses a path no rule
  matches. `tests/security/entitlement-routes.test.ts` scans `app/` so a new route without a rule fails the build.

`navFor()` builds the owner's menu (a Run-only business sees Today, Results, Agents, Approvals, Specialist, Settings,
Billing) and `ownerHome()` where they land. `run-intake.ts` holds the industry and result a Run business works towards.
Later stages reuse `entitled()`, `assertEntitled()`, `hasProduct()` and `pathAllowed()`; add new paths to `ROUTE_RULES`.

## Services (per person, migration 0090)

The owner chooses what each person may use on Team → person → Services (`setServices` in `modules/business`):
Sales, Calls, Texting, Research, Marketing and AI agents (`services.ts`). Stored on `identity.users.services`; null
means no limit, which is everyone until an owner switches something off. Services only take away: the business's
products and the person's role still apply, and a service never widens a role (`docs/decisions/0002-per-person-services.md`).

- **Per permission:** `PERMISSION_SERVICES` names each permission's services (typed over every permission). `can()`
  refuses a permission whose services are all off. `calls.make` is the permission for placing a call (Calls service).
- **Per path:** `SERVICE_ROUTE_RULES`; `authorize()` refuses `/sales` without Sales, research pages without Research,
  and so on, audited as `security.permission_denied` with `reason: service_off`.
- **Database:** `identity.guard_services` lets only an owner of the same business (or the platform) change a list,
  never their own; owners and staff can't have one; `users_services_valid` allows known names, each once.
  `identity.session_lookup` returns the list, so it applies from the person's next request.
- `servicesForRole()` (permissions.ts) lists what the owner can switch for a role in this business. When every offered
  service is on, the list is stored as null, so a product added later reaches the person.

On a business's own address (white-label), `signIn({ onlyTenant })` and the guard accept only that business's people.

## Events

Publishes `user.joined`. `business` publishes `user.services_changed` when an owner changes someone's services. (Most team events are published by `business` and `admin`, which call into this module.)
Consumes none.

## Rules this module enforces

- Nobody changes their own role. Owners assign Marketing lead, Marketing member and Sales; only the super admin assigns owners.
- MFA is required for super admin and owners before a full session exists. Anyone can turn their own two-step off from their settings; if their role or business requires it, the next sign-in asks them to set it up again.
- Tokens (session, invite, reset, sign-up) are random; only their SHA-256 hash is stored.
- Sign-up and reset never reveal whether an email already has an account.
- One account per mailbox (migration 0088, finding S-200). `identity.canonical_email()` drops a `+tag` on every domain,
  dots and `googlemail.com` for Gmail, and a Yahoo `-keyword`; `users.email_canonical` stores it (indexed). Every
  "already has an account" check compares it (sign-up start and finish, owner invites, invitation accept, owner- and
  console-made logins, the console's new owner), and the `users_one_per_mailbox` trigger refuses a second account for
  the same mailbox from any path. People still sign in with, and are emailed at, the address as typed. Accounts that
  already shared a mailbox before 0088 are left alone and listed by the migration for a person to decide.
  Password reset (0089) also finds the account by its mailbox and always mails the account's own address. A lost race
  for an email or username surfaces as `AccountExists` (errors.ts), which commands answer in plain words.

Tests: `tests/identity/`, `tests/security/`.
