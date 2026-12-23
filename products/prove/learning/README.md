# learning

Closes the loop: sales and ad results (events only) → per-experiment numbers → prediction vs reality → accuracy per
model, business and segment → real customer language back to that business's personas.

## Files

`index.ts` (event consumer and screen functions), `aggregate.ts` (funnel numbers per experiment), `calibrate.ts`
(prediction vs reality, grounding), `categories.ts` (objection categories), `manual.ts` and `manual-store.ts`
(post-launch signals entered by hand), `view.ts` (the Learning page and the owner card), `labels.ts`.

## Tables (`learning` schema)

`signals`, `experiments`, `accuracy`, `changes`, `phrases`, `grounding_state`, `manual_signals`, `ad_campaigns`, `ad_results`, `ai_decisions` (each
person's approve / edit / reject on AI work, ids and labels only).

## Events

Consumes (`learning.loop`): `research.experiment_completed`, `research.buyer_profile.approved`,
`research.personas_refreshed`, `prospect_list.drafted`, `prospect_list.approved`, `sales.lead_signal`,
`sales.objection_heard`, `ad.draft_created`, `ad.results_reported`, and the AI layer's feedback: `ai.draft_approved`,
`ai.draft_rejected`, `marketing.approval_decided` (AI drafts only) and `approval.decided` (agents' hand-offs), read by
`aiFeedback()` (owner only).
Publishes `learning.accuracy_updated`, `learning.grounding_updated`, `learning.manual_signal_recorded`.

## Privacy

Everything is per business. Marketing sees summaries only (no lead, rep, call or email), and only with enough leads
behind them. The super admin sees scores per engine version, and only where 3 or more businesses contribute.
Salespeople can't call any of this (server check) or read the tables (RLS).

Tests: `tests/loop/`.
