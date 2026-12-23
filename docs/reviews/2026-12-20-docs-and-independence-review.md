# Review: documentation and module independence (2026-12-20)

Asked by the owner on 2026-12-20: confirm that everything going to production explains why it exists, and that every
part of the platform works on its own so that a failure can be fixed in one place. Reviewed `main` at `1434fc4`
(PR 108 merged). PRs 107, 109 and 110 were still open, so files they change were measured but not edited.

The rule being checked is section 5 of `docs/products/shared-rules.md`: a header on every file, a doc comment on
every export, a comment on every non-obvious line, a README per module, and no comments on obvious lines.

## Summary

| Check | Result |
| --- | --- |
| Exports with a doc comment (TypeScript) | 3,946 of 4,122 (96%). 176 missing, 152 outside open PRs |
| Source files with a header comment (TypeScript, not tests) | 326 of 657 have none. Nearly all of those (321) do document their exports, but say nothing about why the file exists |
| Test files with a header | 8 of 226 |
| Pages that name their route and server permission | 72 of 91 |
| Python files with a module docstring | 109 of 109 |
| Public Python functions/classes with a docstring (not tests) | 81 missing |
| SQL migrations with a header | 81 of 82 (0002 has none) |
| Migrations that say how to undo them | 13 of 82 (rule 7 says every migration can be undone) |
| Modules with a README | every app module and `shared/`. The 7 engine folders have none (only `engines/README.md`) |
| Automatic check that stops undocumented code | none. Nothing fails when a file or export has no comment, so coverage drifts back |
| Module boundary tests (`tests/architecture`) | 22 of 22 pass |
| SQL in pages or components | none |
| Error screens per area | yes, for app, console, sales, marketing and the research pages |
| Typecheck | passes |

**Short answer to the owner:** most code already explains itself at the function level, but about half the files
lack a file-level "why", the rule has no automatic guard, and the modules are not yet fully independent: six
pairs of modules depend on each other in both directions, and four modules have no front door.

## Documentation findings

- **D1. No guard.** The rule lives only in a document. Add `tests/architecture/docs-coverage.test.ts`: every
  source file starts with a header, every export has `/** */`, every page header names its route and permission.
  It starts with an allow-list of today's gaps that may only shrink, so new code can't add more.
- **D2. 326 source files have no file header** (319 outside open PRs). Largest groups: `platform/integrations` (70), `products/prove/research`
  (64), `app/marketing` (44), `app/console` (34), `app/app` (33), `app/sales` (30), `app/(auth)` (26).
- **D3. 152 exports have no doc comment** (outside open PRs). Mostly page and layout components in `app/` and a few
  module types.
- **D4. 19 pages don't name their route and server permission** in the header.
- **D5. 69 migrations don't say how to undo them.** They are already applied, so the fix is a written undo for
  each in `docs/migrations-undo.md` (one place), plus a guard that every new migration has an `-- Undo:` block.
- **D6. 81 public Python functions have no docstring** (engine wrappers and the media service).
- **D7. Tests have no headers** (218 files). Lower priority, since test names describe behaviour, but a one-line
  header saying which rule each file protects helps the bug fixer pick the right test.
- **D8. Engine folders have no README** of their own.

## Independence findings

How a failure stays in one place today: each module owns one schema and RLS; `tests/architecture` stops a module
reading another's tables; outside providers go through `platform/integrations` with timeouts, retries and a circuit
breaker per provider; research engines are separate services reached only over HTTP; each area has its own error
screen; modules hand work to each other through the outbox. That is a sound base.

What still couples modules:

- **I1. Six two-way dependencies.** When A needs B and B needs A, a break in one can stop the other, and neither
  can be changed or tested alone.
  - `admin ↔ billing`, `admin ↔ business`: the price book lives in `platform/admin/console.ts` (a 564-line
    console query file), and billing, business and signup import it from there.
  - `admin ↔ integrations`: integrations raise alerts through `platform/admin/alerts.ts`, while the console reads
    integrations.
  - `privacy ↔ sales`, `privacy ↔ agents`, `privacy ↔ integrations`: privacy's 30-day deletion calls each
    module's `erase` directly, and those modules call privacy's opt-out helpers.
- **I2. Four modules have no front door** (`index.ts`): `identity`, `admin`, `billing`, `business`. Other code
  reaches into their inner files (identity: 13 files from outside; billing: 5; admin: 4). Moving code inside them
  breaks callers elsewhere.
- **I3. Pages reach into module internals.** `app/` imports `platform/identity/*` 105 times, `admin/*` 36,
  `research/*` 29, `business/*` 29.
- **I4. Very large files.** `products/prove/research/index.ts` (1,463 lines) and `platform/admin/commands.ts` (1,130) each
  mix many features, so a fix to one risks the others.
- **I5. Research makes a few outside calls of its own** (web page reading in `products/prove/research/brief/`). They have
  timeouts and the model calls go through the AI gateway, so this is minor; it's noted for the next research change.

## Fix plan

Step 1 can go ahead now (no behaviour change). Steps 2 to 5 change structure and wait for the owner's OK.

1. **Documentation backfill + guard (no behaviour change).** Headers, doc comments and route/permission lines for
   every file not touched by an open PR; the docs-coverage test with a shrinking allow-list; the migration undo
   register and an `-- Undo:` guard for new migrations; engine READMEs; Python docstrings. Files in PRs 107,
   109 and 110 follow once those merge.
2. **Break the admin cycles.** Move the price book read into `platform/billing/price-book.ts` (billing owns money;
   admin keeps publishing it through that function). Move system alerts into `platform/ops` (which already holds the
   problem list) so integrations no longer import admin. No table moves, no migration.
3. **Break the privacy cycles.** Privacy stops calling each module's `erase`. It publishes
   `privacy.subject_erase_requested` on the outbox and each module erases its own rows when the event arrives,
   with a check that every module confirms. Privacy becomes a leaf that only offers opt-out and hashing helpers.
4. **Front doors.** Add `index.ts` to identity, admin, billing and business; switch callers to them; extend the
   boundary test so imports from another module must go through its `index.ts`.
5. **Split the two largest files** by feature (research: briefs, runs, results, chat; admin: businesses, keys, price
   book, people), keeping the same exports through `index.ts`.

Each step is its own pull request with tests first, so any one can be undone alone.

## What step 1 changed (this pull request)

- `tests/architecture/docs-coverage.test.ts` now fails when a source file has no header, an export has no TSDoc, a
  page doesn't name its route and permission, a migration has no header, or a migration from 0082 on has no undo note.
  Next.js entry files' default export and the settings Next reads by name are covered by the file header instead.
- `tests/architecture/docs-coverage.allow.json` lists the 11 files still owed. All of them are changed by open PRs 107,
  109 and 110, so they were left alone to avoid conflicts. The test fails if a listed file starts passing and isn't
  taken off, so the list can only shrink.
- 425 source files now open with a header (and migration 0002 gained one). Where a file's overview was written after its imports, it moved to the top unchanged;
  elsewhere a short header was written. 190 exports gained a TSDoc comment. No code changed.
- Findings F-100 to F-104 are in `docs/findings.md`.

## What step 2 changed

- **Price book and audit labels are leaf files.** `priceBook()` moved from `platform/admin/console.ts` into
  `platform/admin/price-book.ts`, and the audit action names into `platform/admin/audit-labels.ts`. Neither imports
  any other module, so the ten modules that charge credits (ai, billing, business, integrations, learning, research,
  sales) no longer depend on the console's read models, which themselves read identity, billing and integrations.
  `console.ts` re-exports both so console pages are unchanged. Two `await import(...)` workarounds in
  `platform/integrations/numbers.ts` and `outreach-usage.ts` became ordinary imports.
- **Why not move the price book into billing, as the plan said.** Its tables live in the `admin` schema, and
  billing reading them would break the module-boundary rule; moving the tables needs a migration. A leaf file fixes
  the loop with no table move and no migration. Alerts stay in `platform/admin/alerts.ts` for the same reason: that
  file already imported no other module, so integrations using it never closed a loop.
- **New guard: `tests/architecture/module-cycles.test.ts`.** It follows every import (static and dynamic) in
  `modules/` and `shared/`, finds every import loop, and fails if one crosses modules unless it is in its list of
  loops still owed. That list may only shrink. It also checks the leaf files stay leaves and that no other module
  imports `platform/admin/console.ts`.
- **What the list still holds** (one loop, 33 imports): privacy and integrations calling each other (step 3), the
  business phone system adapter finding a lead through sales (step 3), and platform mail in `shared/mail` calling
  into integrations (step 4). No admin file is in any loop now.

## What step 3 changed

- **Privacy imports none of the modules it deletes from.** Sales, integrations and agents each register an eraser
  with privacy (`platform/privacy/erasers.ts`) instead of privacy calling them. The console loads all three
  (`app/console/privacy/erasers.ts`).
- **Why not an outbox event, as the plan said.** An event would make deletion happen later, module by module, so a
  person could be gone from one module and still present in another until the rest caught up, and the super admin
  would no longer see "Deleted from N businesses" when they press the button. With erasers, deletion stays one
  transaction: everywhere or nowhere. If any eraser isn't loaded, the deletion stops before deleting anything and
  fails as a server error, so it lands on the problem list rather than leaving data behind. Tests check the console
  loads every required eraser and that a missing one deletes nothing.
- **The business phone system finds a call's lead without importing sales.** Sales registers its lookup with
  integrations (`platform/integrations/lead-lookup.ts`); the webhook routes already load sales, and a test checks they
  keep doing so. If the lookup were missing, the webhook fails and is retried instead of filing calls without a lead.
- **What the loop list still holds:** platform mail (`shared/mail` and the integrations catalog), owed by step 4.

## What step 4 changed

- **Front doors.** identity, admin, billing and business now have an `index.ts`, so every module has one. 268
  imports in other modules that reached into these modules' inner files (and into privacy and the disclaimer) now go
  through the front door. Each door's header says what is on it and what is left off and why: admin and business keep
  their console and owner-screen files off the door because those read other modules; billing leaves the receipt
  consumer off so only the job runner starts it.
- **Identity has a second door, `accounts.ts`,** for the flows that send email (sign-up, invitations, password resets,
  two-step changes). Email goes out through integrations, and integrations uses identity, so a single door made a loop.
  To keep the main door free of email, the "confirm it's you" code check moved to `code-check.ts` and the email shape
  check to `email-format.ts`; `writeResearchSettings` moved from admin's commands into `research-settings.ts` so the
  research module doesn't load the console's commands.
- **Platform email loop fixed.** The email provider flag moved to `shared/mail/flag.ts`, a file with no imports, so
  the integrations catalog no longer imports the mailer. **No import loop crosses modules any more**; the loop test's
  list of owed loops is empty.
- **New guard: `tests/architecture/module-front-doors.test.ts`.** Every module must have an `index.ts`, and code in
  `modules/` and `shared/` must use it. Its owed list holds 26 deep imports with their reasons: the console and sales
  reaching behind the integrations front door (provider status, routing, prospect search types), research calling the
  AI gateway directly, and the request guards in `shared/security` reading identity (identity's own code uses those
  guards, so they move into identity later). The list may only shrink.
- **Test fix.** `tests/loop/ai-feedback.test.ts` failed only in a full run: earlier files could leave more than one
  batch of events waiting, and one `dispatchEvents` call never reached this file's events. It now delivers until
  nothing is waiting.
- Pages still import modules' inner files (I3). They are the top layer, so this doesn't tie modules together; it is
  left as is.

## What step 5 changed

- **`platform/admin/commands.ts` (1,454 lines) is now 13 files** in `platform/admin/commands/`, one per feature, plus
  `common.ts` for what every command shares (`run`, `log`, plain refusals, input checks). `commands.ts` re-exports
  them, so console pages are unchanged. The largest file is now 308 lines (partner keys).
- **`products/prove/research/index.ts` (1,480 lines) is now 10 files** in `products/prove/research/experiment/`, one per stage of an
  experiment, plus `common.ts`. `index.ts` stays the front door and exports exactly the same names as before, listed
  by name so internal helpers don't leak out. The largest file is now 449 lines (background jobs).
- Both splits were checked by comparing every exported name before and after with the TypeScript compiler: identical.
  No code inside a function changed. Helpers that two files now share gained a doc comment; one comment that had drifted
  onto the wrong line (`TOKEN_OP`) was corrected.
- The front-door test's owed list names the new admin files instead of `commands.ts` (the same deep imports into
  integrations, now spread over three files).

