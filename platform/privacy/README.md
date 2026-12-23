# privacy

One opt-out list for every business, and deletion of a person's data within 30 days of a request
(Integration Rulebook 2). People are stored only as hashes of their normalised email or phone, and shown masked.

## Files

`index.ts` (the public surface), `commands.ts` (opt-out list, deletion requests, public opt-out page, deadline checks),
`optouts.ts` (`isOptedOut`, `optedOutAmong`, `recordOptOut`, called by sales and integrations before any contact),
`subject.ts` (normalise, hash, mask), `repo.ts` (all SQL for the schema), `erasers.ts` (where other modules plug in
their part of a deletion).

## How a deletion reaches other modules

Privacy imports none of the modules it deletes from; that made an import loop (finding F-100). Each module that keeps
personal data registers an eraser: `products/launch/sales/erase.ts`, `platform/integrations/erase.ts`, `products/run/agents/erase.ts`.
`REQUIRED_ERASERS` lists them, and `app/console/privacy/erasers.ts` loads them for the console. Every eraser runs in the
one platform transaction of `completeDeletion`, so a person is removed everywhere or nowhere; if one is missing the
deletion throws before anything is deleted. A new module that keeps personal data adds its name to `REQUIRED_ERASERS`,
registers an eraser and is loaded in `app/console/privacy/erasers.ts` (`platform/tests/privacy/erasers.test.ts` checks this).

## How phone numbers match (migration 0084)

A phone written with its + country code is stored and checked by its full number (SHA-256 of `phone:+<digits>`), so
a STOP from +44 20 7946 0958 no longer blocks +1 207 946 0958. Every phone entry also keeps its last-10 fingerprint
(`loose_hash`). Entries from before 0084, and numbers typed without a country code, are matched on their last 10
digits against everything: blocking too many is a nuisance, texting someone who said STOP is a breach. Old entries are
never removed by this. Other modules keep storing the last-10 fingerprint (`hashSubject`) to link and erase records;
`isOptedOutHashed` and `optedOutAmong` therefore match those on the last 10 digits too. The rule lives in one SQL
function, `privacy.opted_out_subjects`. Callers get the precise match by passing numbers with their `+`.

## Tables (`privacy` schema)

`opt_outs`, `deletion_requests`, `public_hits` (rate limiting the public page by hashed IP).

## Events

Publishes `privacy.opted_out`, `privacy.opt_out_removed`, `privacy.deletion_requested`, `privacy.deletion_completed`,
`privacy.deletion_cancelled`. Consumes none.

## Access

The console screens need `privacy.manage` (super admin). Businesses may request a deletion (`business.settings`).
The public opt-out page needs no sign-in and is rate limited.

Tests: `platform/tests/privacy/`.
