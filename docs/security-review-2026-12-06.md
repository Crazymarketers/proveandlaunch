# Security review, 2026-12-06

Scope: everything on `main` at 19c3d44 that landed after the 2026-12-04 review (PR 29), with the focus on PRs 45 to 59:
staff logins and temporary passwords, the password eye, business Stripe Connect, live partner key checks, Console →
Integrations, the engines registry, personal mailboxes (Gmail, Outlook, IMAP/SMTP), the pricing review, the support access
gate (0053), research media uploads and the media service (0054/0055), the engine fixes, and the missing pages (Autopilot,
Inbox, Sequences, profile, owner sales setup; 0060). Standard: OWASP ASVS 4.0.3 Level 2. Findings fixed in earlier reviews
are not repeated.

Baseline before changes: 2,165 tests pass, typecheck and lint clean.

## Findings, most serious first

| # | Severity | Finding | Status |
|---|---|---|---|
| H1 | High | Support access gate missing on 15 tables with business content | Fixed (0061) |
| M1 | Medium | Changing the research AI address sent the saved key to the new address | Fixed |
| M2 | Medium | Stripe Connect webhook was redirected to sign-in, so paid invoices never arrived | Fixed |
| L1 | Low | An owner could hand a lead to a marketing member or a removed person | Fixed |
| L2 | Low | Engine run ids were written into SQL text (validated, but not parameterised) | Fixed |
| L3 | Low | "Change password" on My profile has no limit on wrong current-password guesses | Open |
| L4 | Low | One owner can reset a username-only co-owner and receive their temporary password | Open |
| — | Bug | Microphone blocked on the research brief, so spoken answers never worked | Fixed |

### H1. Support access gate missing on newer content tables (ASVS 4.1.3, 4.2.1)

Migration 0053 made the database refuse platform staff a business's content unless the owner approved a support session.
It listed the content tables that existed then. Tables added later never got the gate: research media files, what the media
service saw and heard, smart briefs and spoken answers (0054/0055), Autopilot settings and runs, Inbox state, owner sequences
and each person's profile with phone and signature (0060). Four older tables with business content were also missed: sales
setup (contract, ROI, knowledge base, relationship memory), the business's do-not-contact list, prospect companies and book
transfers. Any signed-in staff member could read these without consent, and the test showed staff could also write briefs.

Fix: `0061_support_gate_new_tables.sql` adds the restrictive gate to all 15. The console's "Seeing and listening" card now
reads counts through `research.console_media_usage()` (numbers only, platform only), like `research.console_runs()`.
`tests/security/support-gate-coverage.test.ts` fails CI when any table with `tenant_id` has neither the gate nor a place on
a short, documented list of operational tables, so a new table can't be missed again.

### M1. Saved research AI key could be redirected (ASVS 2.10.4, 6.4.1; rule 4)

`setResearchModel` checked and kept the saved key at whatever address was typed. Anyone with a super admin session could
change the address to their own server and the saved key would be sent there, then used there by every engine.
`researchModelOptions` already guarded this; the save path didn't.
Fix: changing the address now needs the key pasted again; the saved key only ever goes to the saved address. Test added.

### M2. Stripe Connect webhook never reached the app (ASVS 13.1.x availability, 1.14.x)

`proxy.ts` lists the routes machine callers reach without a session. `/api/stripe/connect` (added with Stripe Connect) was
missing, so Stripe got a redirect to the sign-in page and every Connect event (account status, invoice paid, failed, voided)
was dropped. The route's own signature check was fine; it was never reached.
Fix: added to the list. `tests/security/proxy.test.ts` checks every webhook route gets through and other routes don't.

### L1. Reassigning a lead to someone who can't hold leads (ASVS 4.2.1)

`reassignLead` only checked that the target was in the same business. Fix: the target must be an active owner or
salesperson. Test added.

### L2. Engine run id in SQL text (ASVS 5.3.4)

The media and brief jobs wrote `engine_run_id = '${runId}'` into the SQL. The id was checked against a strict pattern first,
so it wasn't exploitable, but it's now a bound parameter.

### L3. No limit on current-password guesses on My profile (ASVS 2.2.1) — open

Someone holding a signed-in session can try current passwords without a limit. Low, because it needs a live session, and a
right guess only lets them change the password (which also signs other devices out). Suggested: reuse the sign-in lockout
counter for this form.

### L4. Owner resetting a username-only co-owner (ASVS 4.1.3) — open

"Reset access" for a person without an email gives the owner a temporary password to pass on. If a business has two owners
and one is username-only, the other owner receives it. Owners already have the same powers, so the gain is small. Suggested:
only ProveAndLaunch staff reset an owner who has no email.

### Microphone blocked on the research brief (bug found on the way)

`Permissions-Policy` allowed the microphone only under `/sales`, so the "speak your answer" button on
`/marketing/research/new` always failed. Now allowed there too; still blocked everywhere else.

## Checked and found sound

- Staff logins: 16-character random temporary passwords, 7-day expiry, "expired" only shown after the right password,
  pending session can only change the password, all sessions end on change, owners can't create owners.
- Stripe Connect: signature checked on the raw body with its own secret, events claimed once, account mapped to its business
  through a definer function, invoices updated under that business's row-level security.
- Mailboxes: IMAP/SMTP server names must be public DNS names (no IPs, no internal suffixes), fixed TLS ports, 5 failed
  connects per 15 minutes; replies kept per person (RLS), owners see counts only through `mailbox_team_status()`.
- Media uploads: type from the file's first bytes, never the name or browser type; size caps per kind; 8 MB parts with
  sha256; same-origin check; salespeople refused by RLS; per-business quota; virus scan and ffprobe in the media service.
- Media service: website reading is https only, resolves the name, refuses any non-public address, pins the connection to
  the checked address, follows a few redirects with the same checks; every engine call needs the service token and the
  business id, and runs are looked up per business.
- Autopilot: anything that reaches a prospect is capped at "Approve"; the scheduled run only drafts; reps only see and
  approve their own drafts; only owners change company settings or reassign.
- New pages: every server action checks the session and permission, and the module checks again; no provider names on
  business or sales screens other than the business's own accounts (RingCentral, Gmail/Outlook, Stripe).
- New tables in 0046–0060 all have `tenant_id`, row-level security forced, and role limits for sales and marketing.

## Results after the fixes

2,175 tests pass (15 skipped, as before), typecheck and lint clean. Migration 0061 must be applied on Supabase (as the
owner role) before this is merged, because the console's "Seeing and listening" card calls the new function.
