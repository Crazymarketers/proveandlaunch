# ads

A stub until the Meta and Google connection exists. The winning option of an experiment becomes a campaign draft linked
to that experiment. All copy goes through the marketing approvals inbox. Publishing is switched off; nothing leaves the
platform (`PUBLISH_OFF`).

## Flow

`createDraftFromExperiment` stores a draft and publishes `ad.draft_created` → marketing turns it into an approval → a
lead decides and marketing publishes `marketing.approval_decided` → this module's consumer (`ads.approvals`) applies the
decision, with any edited copy. Later, `ad.results_reported` will feed learning.

## Tables (`ads` schema)

`campaign_drafts`, `receipts` (consumer de-duplication).

## Access

`research.workspace`. Tests: `tests/loop/research-loop.test.ts`, `tests/db/rls.test.ts`.
