# Experiment results, desired-outcome mode and persona chat: design

Status: waiting for approval. Branch `claude/project-thread-yuyogm`, built on PR 31 (`claude/project-thread-i4eqva`, the research module contract).

## Why

A marketing team runs a research model and needs to know, on one screen, what the simulated buyers decided, why, and what to do next. Desired-outcome mode turns "here is what happened" into "here is what it takes to reach the number you want". Persona chat lets the team dig into any answer that surprised them. All three are the "test it" part of "test it, sell it, learn from it": they end in a buyer profile sent to sales and a run the Learning area can later score.

## Goals

- One results page, same layout for all four models (Buyer panel, Scenario simulation, Social reaction, Market simulation), nine sections in the order asked.
- Desired-outcome mode: the team states a target, the platform proposes concrete changes, re-runs with each, loops up to the plan's round limit, stops when the target is hit or progress flattens, and explains what worked. Every extra round shows a credit estimate and needs a yes first.
- Persona chat: follow-up questions to one persona or the whole group after a run.

## Non-goals

- Building the research workspace, the create/run screens or navigation (research screens thread).
- The credit ledger, estimates and plan limits themselves (shared research layer thread). This work calls them.
- The disclaimer text and component (disclaimer thread). This page leaves a fixed slot that is always shown.
- Turning a buyer profile into prospect filters, or the sales hand-off event (research-to-sales thread). The button calls their function.
- Scoring predictions against reality (Learning area thread).
- Real engine adapters (adapter threads). Everything here runs on the mock engine, with no LLM spend in tests.

## Anti-goals

- An engine name, engine commit, LLM model or our cost price anywhere a business can see, including the PDF and persona chat answers.
- Charging for a round or a chat question the person did not say yes to.
- Treating simulated results as real customer research: the disclaimer is on every view, the PDF and the chat.

## Constraints

- Keep the existing design. The canvas already has a "Research results" screen (`Results.dc.html`, `flow-client-06-results`): header with model and goal, verdict headline, KPI tiles, bar chart, "What the virtual audience said" quotes, "Simulated people, not real customers.", segment table, "Open use case" and "Retest" actions. This page extends that layout with the new sections, same type, colours and components.
- Merge-blocking rules: tenant RLS on every new table, `assertCan()` on the server, audit log in the same transaction, modules talk only through events or exported functions, tests first, five states on every screen, phone width, keyboard, AA contrast.
- Roles: marketing lead and marketing member (replacing CMO, separate thread); owner can view. Sales gets no research access. Extra paid rounds need a marketing lead.
- Engine output is untrusted: schema-checked, plain text only, links http(s) only.
- Hosting is Cloudflare Workers: no native PDF library.

## Approaches for desired-outcome rounds (picked: A, 2026-12-04)

How each round tests the proposed changes:

- **A. One run per change (recommended).** Each round tries up to 3 changes; each becomes its own run with that one change applied, measured against the target. The best one carries into the next round. Clean answer to "what worked", matches "re-run the simulation with each change". Costs about 3 runs a round; the lead can untick changes to spend less.
- **B. One run per round, changes side by side.** All changes go to the same panel as options in one run. About a third of the cost, but the same people judge every version (they anchor on each other), and per-segment targets like "Texas clinic owners" are less reliable.
- **C. One change per round.** Cheapest per round, but takes many more rounds (and more waiting) to find the winner.

## The design

### 1. Contract additions (additive, optional, in `products/prove/research/types.ts`)

The current `ResearchResult` can't fill sections 3 and 4 fully. Added, all optional so existing adapters keep passing:

- Per persona: `segment`, `initialStance`, `reasoning` (full text), `interview` (question/answer pairs).
- `opinionShift`: stance counts per round (`round`, `label`, counts for strong yes … strong no). The Social reaction model sends every round (the timeline); the others send "before discussion" and "after discussion".
- Per recommendation: `lever` (message, offer, price, feature, audience, timing) and an optional concrete `proposal` text. Desired-outcome mode uses these.
- Objection counts are derived (`frequency × personas`), not a new field.
- Mock engine fills all of them. The adapter threads get a note.
- Engine contract gets one optional method, `ask(ref, { personaIds | "all", question })`, for persona chat.

### 2. Results page

Route `app/app/research/[experimentId]/results`, server-rendered, data from `research.getResults()` (business view). Sections in order:

1. Verdict: one sentence, confidence level and the reasons.
2. Scoreboard: options or segments ranked by score, with n.
3. Reactions: persona card grid (who, first reaction, final position, quote). Filters: segment, sentiment (final stance), objection, working without JavaScript via query string. A card opens a side panel with full reasoning and the interview; the panel has its own URL so it is linkable and the back button closes it.
4. How opinion moved: initial vs final stance bars; Social reaction shows the round-by-round timeline.
5. Objections and themes, ranked, with "raised by N of M".
6. Recommendations ranked by expected impact.
7. Evidence: every source, linked (opens in a new tab, `rel="noopener noreferrer"`).
8. Next steps: Run a follow-up (new draft prefilled from this one, linked as its parent), Set a desired outcome, Send buyer profile to sales (calls the research-to-sales function; disabled with an explanation until that merges), Approve ad copy (only for the ad model; marketing lead only; audited), Export PDF.
9. Disclaimer slot, always visible, also printed in the PDF.

States: loading (skeleton), still running (status and progress, from `getStatus`), failed (plain reason, refund note), empty filter result, permission denied (sales and anyone without access), success.

Export PDF: a print view of the same page with a print stylesheet (browser "Save as PDF"), so nothing heavy runs on the Worker. Audited as an export.

### 3. Desired-outcome mode

- **Stating a target.** A short form builds the sentence, so it is never ambiguous:
  - "At least X% say yes" (purchase intent, price acceptance), optionally among one segment: "60% purchase intent among Texas clinic owners", "price accepted by 50% of the buying group".
  - "Option A scores above option B": "Ad above competitor". The page says plainly this is predicted appeal, not a click-through rate.
  - "Backlash risk low": at most X% negative and no high-severity objection.
  - "Option scores at least N".
  The target is measured on each run's result by one function, tested on its own.
- **Proposing changes.** From the latest run's recommendations that have a lever, up to 3 per round, never repeating a change already tried. The lead can edit or untick each before saying yes.
- **Each round.** Shows the credit estimate (from the shared research layer) and runs only after "Run round N for up to X credits". A marketing member can propose a round; a marketing lead approves it. Credits are held at the start and unused credits refunded; failed runs refund in full (shared layer).
- **Stopping.** Target reached; or improvement under 2 points for 2 rounds in a row ("progress has flattened"); or the plan's round limit (plan setting, default 3); or the person stops it.
- **Table.** Each version vs the target: round, change, measured value, gap to target, change from the previous best, credits used.
- **Summary.** What worked and what didn't, built from the measured differences per change and lever, not free text from an engine.
- **Data.** New tables `research.outcome_goals`, `research.outcome_rounds`, `research.outcome_variants` (each with `tenant_id` and RLS), events `research.outcome_started`, `_round_completed`, `_reached`, `_stopped`. No brief or result text in events or the audit log.

### 4. Persona chat

- After a run is complete, a chat panel on the results page: pick one persona or "Everyone".
- Each question shows its credit cost first. Up to 20 questions a run per day, 500 characters each.
- The question goes to the engine through `ask()` as data, never as instructions; answers are schema-checked, plain text, capped in length, and the reply never names the engine.
- Stored in `research.persona_chats` (tenant RLS), deleted with the experiment.
- The disclaimer shows in the chat panel too.

### 5. Permissions

New actions in `platform/identity/permissions.ts`: `research.results.view` (owner, marketing lead, marketing member), `research.outcome.run` (marketing lead, member proposes), `research.outcome.approve_round` (marketing lead), `research.chat` (marketing lead, marketing member), `research.ad_copy.approve` (marketing lead). Sales: none. Roles come from the Marketing department work (`owner | marketing_lead | marketing_member | sales`, helpers `isMarketing`, `isMarketingLead`); extra paid rounds go through its budget gate `marketing.checkRunBudget(q, actor, credits)`, and `needs_approval` sends the round to the lead's approvals inbox.

### 6. Tests first

RLS on each new table (other business can't read or write), permissions per role, sales denied everywhere, target measuring function, stop rules, refusal of a round without an accepted estimate, refund on failure, no engine name in any business response or the PDF, chat input treated as data, five states rendered.

## Dependencies on other threads

Built against small interfaces with clearly marked stand-ins, swapped when each lands: shared research layer (estimate, hold, charge, refund, plan round limit), marketing roles, disclaimer component, buyer-profile hand-off, research screens (navigation). I will message those threads with the interfaces I expect.

## Left to the builder

File layout inside `products/prove/research`, component split, exact copy (within the design's voice), skeleton shapes.
