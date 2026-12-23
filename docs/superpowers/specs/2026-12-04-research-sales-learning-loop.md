# Research → sales → learning loop (approved 2026-12-04, built)

Thread "Connect research to sales and learning", 2026-12-04. Built on the research module branch (PR 31). "CMO" below means the marketing lead (the Marketing department thread is renaming the role); every check uses a permission name, not a role, so the rename is a one-line change.

## The rule this design keeps

No module reads another module's tables. Everything below moves through `shared/events` (transactional outbox, one consumer cursor each) or a function a module exports. Event payloads carry ids and numbers only, never names, addresses, message text or call content.

## 1. Research → prospects

**Who owns what.** Research owns the experiment and its buyer profile. Integrations owns provider search (TheirStack signals, Apollo/Lusha contacts, cache-first store, credits). Sales owns lists, leads and playbooks (lists are already sales tables). So "integrations turns it into a search" becomes: integrations exports `searchForProfile(q, profile)` that does the mapping and the cache-first search; the sales module's consumer calls it and writes the draft list. Nobody crosses a table boundary.

Flow:
1. CMO clicks **Send buyer profile to sales** on a complete experiment → `research.sendBuyerProfile(actor, experimentId)`. Checked with `assertCan("marketing.approve")`, audited, and publishes
   `research.buyer_profile.approved { experimentId, modelType, profile: { industries, companySize, locations, jobTitles, signals }, playbook: { objections: [{label, detail}], recommendations: [...] } }`.
   The profile is targeting criteria, not personal data, so it is safe in a payload. Sending twice is refused while a draft list for that experiment is open.
2. Sales consumer `sales.research-profiles` receives it, calls `integrations.searchForProfile()`:
   - maps plain-word industries/sizes/locations onto the existing filter lists (unmapped words are kept and shown as "not matched");
   - signals with kind `hiring` go to TheirStack (only where `THEIRSTACK_TENANTS` allows; otherwise skipped and shown as "signal search not available");
   - companies and people come from the cache first, then Apollo/Lusha via the existing routing. **No reveal happens here**: emails and phones stay hidden, so no credits are spent automatically.
3. Sales creates a **draft list** (`sales.lists.status = 'draft'`, `experiment_id`) with up to 200 companies and their people, and a **draft playbook** (`sales.playbooks`, `experiment_id`): top objections from the result, a suggested answer for each (from the result's recommendations), and messaging lines. Publishes `prospect_list.drafted { listId, experimentId, companies, people, revealCredits }`.
4. CMO opens the draft: sees companies, people (names and titles only), "Revealing all contacts costs up to N credits" (from the price book, before any spend), edits playbook answers and messaging, removes rows, then **Approve list and playbook**. `assertCan("marketing.approve")`, audited. List becomes `approved`, playbook `approved`, publishes `prospect_list.approved { listId, experimentId }`.
5. Sales reps then see the list in Prospect lists and the playbook on the lead and call screens. Reveals stay per contact, with the cost shown first, as today.

## 2. Research → ads (stub)

New small module `products/launch/ads`, table `ads.campaign_drafts (tenant_id, experiment_id, option_label, headline, body, status draft|approved, approved_by)`.
- CMO picks the winning option on a result → `ads.createDraftFromExperiment()` (reads the result through `research.resultForTenant()`, not the table). Copy is editable; status stays `draft` until the CMO approves it (`marketing.approve`, audited).
- **Publish** is shown disabled: "Publishing to Meta and Google comes with the ads connection." No provider code.
- Event types are defined now so learning is ready: `ad.draft_created`, `ad.copy_approved`, and later `ad.results_reported { campaignId, experimentId, impressions, clicks, conversions, spendCents, periodEnd }`. Learning already consumes the last one; it just never arrives yet.

## 3. Sales and ads → learning

**Attribution lives in sales.** A lead created from an approved research list stores `experiment_id` (new nullable column on `sales.leads`, copied from the list). Calls, emails, meetings and replies are mostly recorded by integrations, which doesn't know about experiments, so rather than teach integrations about research, the sales module publishes one attributed event whenever it records something on a lead that has an experiment id:

`sales.lead_signal { experimentId, leadId, kind, outcome?, stage?, valueCents?, segment, at }`
- `kind`: `call_made | call_connected | email_sent | email_replied | meeting_booked | meeting_held | outcome_tagged | stage_changed | deal_won | deal_lost`
- `outcome`: `interested | too_expensive | not_now | wrong_fit`
- `segment`: the lead's industry + size band, so accuracy can be scored per segment.

Sales emits it from the places that already handle these events (`logActivityIn`, `moveStage`, `applyCallEvent`, `applySequenceEvent`, meeting sync). Leads without an experiment emit nothing new.

**Objections in customers' own words.** When a rep tags an outcome they can add "What did they say?" (already the activity note). Sales publishes `sales.objection_heard { experimentId, leadId, outcome, phrase }` with the phrase cleaned: emails, phone numbers, URLs and names on the lead removed, cut to 200 characters. This is the only event with free text, and it goes only to learning. Call transcripts and email reply text are a later step (they need AI extraction and a privacy check).

**New module `products/prove/learning`** (own schema, RLS, consumer cursor):
- `learning.signals` (one row per event, idempotent on event id) and `learning.phrases` (cleaned phrases, with a category).
- Aggregates per experiment: leads, contact rate (contacted/leads), positive reply rate (interested + replied / contacted), meetings, wins, win rate, revenue, top real objections (category + share + up to 3 example phrases).
- Category for phrases and predicted objections: a fixed list (price, timing, fit, trust, competitor, authority, need, other) by keyword rules now, swappable for an AI classifier later. Outcome tags count directly (too expensive → price, not now → timing, wrong fit → fit).

## 4. Learning → research (calibration)

Consumer `learning.research` also reads `research.experiment_completed` and pulls the prediction through `research.predictionFor(q, id)` (an exported function returning top objections, best/worst segments, option scores; no table reads).

Comparisons, each scored 0–100:
| Prediction | Reality | Score |
|---|---|---|
| Top 3 objections | Top 3 real objection categories | overlap, weighted by rank |
| Best segment | Segment with the best meetings/contacted rate | 100 if same, 50 if in predicted top 3, else 0 |
| Winning option (ads) | Highest real CTR once ads report | same rule |

- A score only counts once there is enough evidence: at least 20 contacted leads (objections, segments) or 1,000 impressions (ads). Before that the track record says "Not enough results yet (12 of 20 contacted)".
- Stored in `learning.accuracy (tenant_id, model_type, segment, comparison, experiment_id, score, sample)`, rolled up per model per tenant and per model + segment.
- `learning.trackRecord(actor, modelType)` is what the results page shows as "Track record": e.g. "Buyer panel: 72% accurate on objections across 4 experiments with real results."
- **Personas.** When an experiment's real objections cross the threshold, learning publishes `learning.grounding_updated { modelType, segment, phrases: [...up to 20 cleaned phrases with category and share] }`. The research module (shared research layer) stores them against that tenant's personas and adds them to the next run's inputs as "what real customers said". The phrases never leave the tenant: the event carries the tenant id from the outbox, consumers run inside that tenant's RLS, and there is no cross-tenant aggregate anywhere in this design.
- Super admin "anonymised accuracy per engine" (in the review list) is a separate, opt-in aggregate of scores only (no phrases), not built here unless you say so.

## 5. Dashboards (data functions; screens with the Learning area thread)

| Who | Function | Shows |
|---|---|---|
| CMO | `learning.experimentFunnel(actor)` | per experiment: leads → contacted → meetings → deals → revenue, plus accuracy |
| CMO | `learning.insight(actor, experimentId)` | summaries only: "60% of tagged leads said too expensive", top phrases. Never a lead, rep, call or email. Groups under 5 leads are hidden ("Fewer than 5 leads, not shown yet") so a summary can't point at one customer |
| Owner | `learning.ownerSummary(actor)` | revenue influenced by research (won value on attributed leads), credits spent on research + reveals for those lists, return = revenue ÷ credit cost |
| Sales | existing screens | only their leads and approved playbooks; no experiment names, scores or research data. Rep-level RLS already limits leads |

Agreed with the Learning area thread (it builds the screens): learning also exports `loopFor`, `predictionVsReality`, `trackRecord`, `learnedChanges`, `signalSources`, `ownerSummary`, `engineAccuracy` (super admin, scores only, cells under 3 businesses hidden) with the shapes that thread proposed. An "actual" shows at 5+ signals and is scored match/partial/miss at the thresholds above. That thread owns manual signals for Reaction/Market (`learning.manual_signal_recorded`), which this module consumes. The results thread places "Track record" on the results page.

## Permissions (all server-side, `assertCan`)

Uses the Marketing department thread's permissions (roles owner | marketing_lead | marketing_member | sales):
- `marketing.approve` (marketing lead): send buyer profile to sales, approve the draft list and playbook, approve ad copy.
- `marketing.insight` (aggregates only, breakdowns under 5 hidden): funnel, insight, prediction vs reality, track record.
- `playbooks.read` (sales and marketing): approved playbooks, with experiment details stripped for sales.
- `learning.owner_summary`: owner.
- Sales role: none of the above. Tests prove a rep gets "permission denied" on every learning and research call, and that playbook reads strip experiment details.

## Migrations

`0035_research_loop.sql` (0034 is the Marketing department's; final number agreed with the other threads at merge): `sales.lists.status/experiment_id`, `sales.leads.experiment_id`, `sales.playbooks`, `ads.campaign_drafts`, `learning.*` tables, all with `tenant_id`, RLS, grants to `proveandlaunch_app` only.

## Tests first

1. Tenant isolation for every new table (business A can't see B's lists, playbooks, signals, phrases, accuracy, drafts).
2. Permissions: rep denied; marketing member denied approve (if the Marketing thread makes approve lead-only); nobody approves for another tenant.
3. Event contract: payloads match types; no personal data in payloads (scanner test over all new event types); phrase cleaner removes emails/phones/URLs/lead names.
4. End-to-end with the mock engine and mock adapters: complete experiment → send profile → draft list → approve → rep logs call + tags "Too expensive" with a phrase → books meeting → wins → learning funnel numbers, top objection, accuracy score after threshold, grounding event received by research.
5. Idempotency: redelivered events don't double-count.
6. Credits: drafting spends nothing; reveal cost shown equals price book.

## Not in this build

Meta/Google publishing, transcript and email-reply objection mining, AI phrase classification, cross-tenant anonymised accuracy for the console, screens owned by other threads.

## As built (changes from the design above)

- **Sending twice:** research records `sent_to_sales_at` on the experiment and refuses a second send ("already sent"). An experiment with no buyer profile (Reaction runs, B2C Market runs) is refused with "This experiment found no buyers to send to sales."; `hasBuyerProfile()` tells screens whether to show the button.
- **Ad copy approval** goes through the Marketing department's approvals inbox, events only: ads publishes `ad.draft_created { draftId, experimentId, optionLabel, submittedBy }`; the inbox publishes `marketing.approval_decided` (with `editedPayload` for edited copy); ads applies it. Ads never approves on its own.
- **Leads** from an approved research list get `source = 'research'` and the experiment id when a rep makes them. `lead.created` on such a lead becomes signal kind `lead_added`, so the funnel counts leads nobody has contacted yet.
- **Real objections** come from the rep's note on the tagged activity; categories (price, timing, fit, trust, competitor, authority, need, other) by keyword rules in `products/prove/learning/categories.ts`.
- **Per-segment accuracy** is stored for the top objection where one segment alone has 20+ contacted leads.
- **Credits spent** in the owner summary are the billing ledger's research and reveal operations since the first experiment, so the return is a floor.
- **Screens** are not part of this change: the research screens thread adds "Send buyer profile to sales", the Marketing department's Approvals and Playbooks screens use the sales functions, and the Learning area and results threads build on the learning functions.
