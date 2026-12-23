# ads

The "run the ads" step of the loop. The winning option of an experiment becomes a campaign draft linked to that
experiment. All copy goes through the marketing approvals inbox. Publishing straight to Meta and Google waits for the ads
connection (`PUBLISH_OFF`), so a business launches an approved ad on its own ad account, records the launch here, and
reports the real results. Those results feed Learning's prediction vs reality.

## Flow

1. `createDraftFromExperiment` stores a draft and publishes `ad.draft_created` → marketing turns it into an approval → a
   lead decides and marketing publishes `marketing.approval_decided` → this module's consumer (`ads.approvals`) applies the
   decision, with any edited copy.
2. `launchDraft` (launches.ts) records an approved draft as live on one channel (Facebook and Instagram, Google, LinkedIn,
   TikTok or somewhere else) and returns a tracked link: the landing page with UTM tags (`utm_source`, `utm_medium`,
   `utm_campaign` from the headline, `utm_content` from the draft id). Publishes `ad.launched`.
3. `reportResults` (one period) or `reportPasted` (rows pasted from the ad platform's export, all or nothing) store real
   impressions, clicks, conversions and spend. Each row publishes `ad.results_reported`, which learning already counts.
4. `stopLaunch` marks it stopped; no results after that day.

When the ads connection exists, a sync job writes the same `ads.results` rows with source `sync`; nothing else changes.

## Rules

- Only approved drafts launch; one launch per draft and channel.
- Landing pages must be public `https://` addresses (no credentials, local or private addresses): `isSafeLandingUrl`.
- Results are append-only and periods never overlap (learning would count the same impressions twice). Checked under a
  per-launch advisory lock; a unique index stops the same period twice.
- Clicks and conversions can't exceed impressions; dates can't be in the future or outside the launch's dates.

## Tables (`ads` schema)

`campaign_drafts`, `receipts` (consumer de-duplication), `launches`, `results` (migration 0062). All have tenant
isolation with forced RLS and refuse salespeople (`no_sales`); content tables carry the support gate.

## Access

- Drafts: `research.workspace`.
- `ads.launch` (owner, marketing lead): launch and stop. Launching spends the business's money.
- `ads.report` (owner, marketing lead, marketing member): read launches and report results.

Screen: `/marketing/ads`. Tests: `products/launch/tests/ads/launches.test.ts`, `tests/loop/research-loop.test.ts`, `tests/db/rls.test.ts`.
