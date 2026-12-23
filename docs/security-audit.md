# Security audit: OWASP ASVS Level 2

**Date:** 2 December 2026
**Scope:** `main` at `7c8dac7` (through PR #11, Slack and email alerts) plus open PR #9 (end-to-end tests and its three fixes).
**Standard:** OWASP ASVS 4.0.3 Level 2 and the security standard in `docs/master-build-agent.md`.
**Method:** read every auth, session, permission, tenant, AI and public route; checked the live schema of a freshly migrated database (row-level security, policies, grants, security-definer functions); ran the full test suite.

## Summary

| Severity | Found | Fixed in this PR | Needs a decision or a setting |
|---|---|---|---|
| Critical | 0 | – | – |
| High | 2 | 1 | 1 (backups, deferred to go-live) |
| Medium | 6 (M5 withdrawn) | 1 | 5 |
| Low | 7 | 0 | 7 |

The foundations are strong. Every table in every app schema has row-level security turned on **and forced**, policies pin rows to `app.current_tenant()`, the context is HMAC-signed so SQL running as the app can't forge it, `proveandlaunch_app` is neither superuser nor BYPASSRLS nor table owner, and all 40+ security-definer functions pin `search_path`. Every signed-in server action calls `requireActor()` and the module checks the permission again. Passwords use Argon2id (OWASP parameters) with a breached-password check, MFA is required for super admin and owners, TOTP steps can't be replayed, sessions are `__Host-` cookies that are HTTP-only, Secure, SameSite=Lax, 30 minutes idle and 8 hours absolute, with a fresh token after the second factor. The AI assistant only reads the current business's data inside one RLS transaction, fences imported text under a random tag, strips instruction-like text, and checks answers for cited sources and unknown links, emails and phone numbers before anyone sees them.

## Findings

### High

#### H1. The client address could be forged, which bypassed the IP rate limits — **fixed**
*ASVS 2.2.1, 7.1.3, 11.1.4*

`requestMeta()` took the **first** `X-Forwarded-For` entry. Cloudflare appends to whatever header the browser sends, so the first entry is whatever the attacker writes. A new fake address on each request gave a new bucket for:
- the sign-in limit of 20 failures per address in 15 minutes, which is the only defence against password spraying across many emails;
- the 10 sign-ups per address per hour, so sign-up emails could be sent to any address without limit (email bombing and HIBP and Argon2 cost);
- the public opt-out page's per-address limit;
- the IP written to every audit log entry, which could be set to anything.

**Fix:** new `shared/security/client-ip.ts`. It uses `CF-Connecting-IP` (set by Cloudflare, can't be set by the browser), then the **last** `X-Forwarded-For` entry (added by the nearest proxy), then `X-Real-IP`, and only accepts a valid IPv4 or IPv6 address, otherwise `unknown`. Tests in `tests/security/client-ip.test.ts`.

#### H2. No daily tested backups — **deferred to go-live (Ajibola, 2 Dec 2026)**
*Brief: "Audit logging, monitoring, daily tested backups". ASVS 8.1.6 (L3 in ASVS, but required by the brief)*

The database is on Supabase's free plan, which has no restorable daily backups. A dropped table, a bad migration or a lost project can't be recovered.

**Decision:** left for go-live. Until then a lost or damaged database can't be restored.

**Fix options at go-live:** upgrade to Supabase Pro (daily backups, 7 days kept, restore from the dashboard), or a nightly encrypted `pg_dump` from a GitHub Action to private storage. Either way, add a monthly restore test to a scratch project and record it.

### Medium

#### M1. People can't see or end their own other sessions
*ASVS 3.3.4; brief: "logout everywhere"*

The super admin can sign anyone out and an owner can reset a team member's access, and a password reset ends every session. But nobody can sign *themselves* out everywhere, or see where they're signed in.
**Fix:** a "Signed in on" list with "Sign out everywhere else" in each person's settings (`identity.revoke_all_sessions` already exists; keep the current session). Needs a small design addition on the canvas first.

#### M2. Five wrong passwords lock any account for 15 minutes, including the super admin
*ASVS 2.2.1 (soft lockout), 11.1.4*

The per-email lock blocks the right password too, so anyone who knows an email can keep that person out by trying five wrong passwords every 15 minutes.
**Fix:** keep the per-address limit (now reliable after H1) as the hard stop, and change the per-email limit to a growing delay, or let the correct password plus a valid code through while sending the account holder an "unusual sign-in attempts" alert.

#### M3. Sign-up says when an email already has an account
*ASVS 2.x / 3.x account enumeration*

`startSignup()` returns `exists` and the page shows a different step. Sign-in and password reset are uniform, so this is the one place that reveals accounts.
**Fix:** always show "check your email", and email the existing account holder "you already have an account; sign in or reset your password".

#### M4. Public deletion requests aren't confirmed by the address owner
*Privacy rulebook; ASVS 4.1.3*

Anyone can type someone else's email on `/opt-out` and ask for deletion. The super admin confirms by typing the email, but has no evidence the requester owns it. (Adding to the opt-out list without proof is normal and harmless; deleting is not.)
**Fix:** send a one-time confirmation link to the address and only open the 30-day request once it's clicked.

#### M5. Withdrawn: `APP_URL` is set
On first read `appUrl()` looked like it would fall back to `http://localhost:3000` in production. `wrangler.jsonc` already sets `APP_URL=https://proveandlaunch.ajibola-2bb.workers.dev` as a deploy variable, so live links are correct. Nothing to do. (A missing value would still fall back silently. Optional hardening: refuse to start in production without it.)

#### M6. One salesperson's leads are kept from another only in app code
*ASVS 4.1.3, 4.2.1 (defence in depth)*

RLS separates businesses. Inside a business, "salespeople see only their own leads" is enforced by `products/launch/sales/leads.ts` (`l.ownerId !== c.userId`) and repo filters, which are correct and tested, but a single missed check in a future query would expose a colleague's leads.
**Fix:** add an RLS policy on `sales.leads`, `sales.activities` and `ai.suggestions` that also requires the lead's `owner_id = app.current_user_id()` when `app.current_role() = 'sales'`. Needs a migration applied in Supabase.

#### M7. The "forgot password" form leaked which emails have accounts when mail fails — **fixed**
*ASVS 2.5.x, 3.x enumeration*

In production no mail provider is registered yet, so `sendMail` throws. For a real account the form errored; for an unknown email it said "sent". That difference revealed accounts.
**Fix:** the public form now logs a failed send and answers the same way. An owner resetting someone's access still sees the error. Test in `platform/tests/identity/business-auth.test.ts`.

### Low

| # | Finding | Fix |
|---|---|---|
| L1 | Breached-password check fails open when HIBP is unreachable (logged as a warning). | Raise a security signal when it fails, so a long outage is noticed. |
| L2 | Recovery codes are stored as unsalted SHA-256 of ~40-bit codes. They only work after the password, so the risk is low. | Hash with a server-side pepper (HMAC) or Argon2id. |
| L3 | `style-src 'unsafe-inline'` in the CSP (React style attributes). Scripts are nonce-locked, so XSS through styles is limited. | Move inline styles to classes over time, then drop it. |
| L4 | Owners and super admins enrol MFA on first sign-in, so a stolen password before first sign-in could enrol the attacker's app. | Send an "MFA was turned on" email once mail is live. |
| L5 | Session cookie is still named `__Host-mf_session` (MiroFish). Harmless. | Rename with a one-time migration of live sessions, or leave. |
| L6 | AI pasted meeting notes go to the model as written (after cleaning and fencing). The rep wrote them, so the risk is low, and output is checked. | Keep `guard.ts` patterns current; review the flagged count in the audit log monthly. |
| L7 | No email provider yet: sign-up codes, invitations and resets can't be delivered in production. | Register a provider with `setMailTransport` at go-live (Integration Rulebook). |

## Checked and fine

| Area | What was checked |
|---|---|
| Tenant isolation | Every table in `identity, platform, admin, billing, integrations, business, sales, ai, privacy` has RLS enabled **and forced** (checked live with `pg_class`). Only `app.context_key` has none, and the app can't read it. No policy is `using (true)`. Context is HMAC-signed and transaction-local. |
| DB role | `proveandlaunch_app`: not superuser, not BYPASSRLS, owns nothing. Audit log is insert and select only for the app (append-only). |
| Security-definer functions | All pin `search_path`; execute revoked from `public` and granted only to the app. |
| Access control | Every signed-in server action calls `requireActor()` (the unauthenticated ones are sign-in, sign-up, setup, invite, reset and opt-out, each rate limited); modules call `assertCan()` again. Role rules (`canAssignRole`) block self-changes; owners can only invite Sales; only the super admin assigns owners. Denials are audited and raised as security signals. |
| Authentication | Argon2id m=19 MiB t=2 p=1 in WASM with bounded parameters; 12-char minimum; HIBP k-anonymity check; uniform answers and dummy hashing for unknown emails; staff only sign in on the staff page. |
| MFA | TOTP secret AES-256-GCM encrypted with its own key; each time step is spent once; 3 wrong codes lock the step; new session token after MFA; recovery codes one-time. |
| Sessions | 256-bit random tokens, only hashes stored; `__Host-` cookie, HTTP-only, Secure, SameSite=Lax; 30 min idle, 8 h absolute; role and status re-read from the database every request; sign-out is POST only. |
| CSRF | Next.js server actions check Origin against Host; no `allowedOrigins` widening; pending-MFA cookie is SameSite=Strict. |
| Input and output | zod on every command; React escapes output; the only `dangerouslySetInnerHTML` is the server-generated QR SVG; CSV exports guard against formula injection; no open redirects. |
| Headers | Nonce CSP with `strict-dynamic`, `frame-ancestors 'none'`, HSTS with preload, nosniff, Referrer-Policy, Permissions-Policy, COOP. |
| Secrets | Worker secrets for keys; provider keys AES-256-GCM in the vault with a separate key; keys shown masked; provider names absent from business and sales screens; Anthropic client pins base URL and key. |
| Webhooks and jobs | Stripe signature checked on the raw body, events claimed once, 1 MB cap; `/api/jobs/run` needs a 32+ char bearer compared in constant time; Slack webhook URL restricted to `hooks.slack.com`. |
| Billing | Checkout confirmation checks the Stripe session belongs to the caller's business. |
| Rate limits | Sign-in (per email and, now reliably, per address), sign-up (per address, code attempts, resend cooldown), password reset (3 per email per hour), first-admin setup, opt-out (per address), AI (30 per person per hour, credits). |
| AI prompt injection | Business's own data only, inside RLS; contact details never sent to the model; sources cleaned, instruction-like text removed, fenced under a random tag; answers must cite real sources; unknown links, emails and phone numbers stripped; nothing is sent without the rep's approval; opted-out leads refused. |
| Logging | Sign-in, sign-out, permission denials, role changes, exports, key changes, AI suggestions and approvals are audited in the same transaction; alerts go to Slack and email (PR #11). |

## Next steps

1. Backups (H2) at go-live, before real customer data.
2. Medium code fixes, in this order: M6 (RLS for reps, migration), M4 (confirm deletion requests), M2 (lockout), M3 (sign-up enumeration), M1 (sessions list, needs a design addition).
