# privacy

One opt-out list for every business, and deletion of a person's data within 30 days of a request
(Integration Rulebook 2). People are stored only as hashes of their normalised email or phone, and shown masked.

## Files

`index.ts` (the public surface), `commands.ts` (opt-out list, deletion requests, public opt-out page, deadline checks),
`optouts.ts` (`isOptedOut`, `optedOutAmong`, `recordOptOut`, called by sales and integrations before any contact),
`subject.ts` (normalise, hash, mask), `repo.ts` (all SQL for the schema).

## Tables (`privacy` schema)

`opt_outs`, `deletion_requests`, `public_hits` (rate limiting the public page by hashed IP).

## Events

Publishes `privacy.opted_out`, `privacy.opt_out_removed`, `privacy.deletion_requested`, `privacy.deletion_completed`,
`privacy.deletion_cancelled`. Consumes none.

## Access

The console screens need `privacy.manage` (super admin). Businesses may request a deletion (`business.settings`).
The public opt-out page needs no sign-in and is rate limited.

Tests: `tests/privacy/`.
