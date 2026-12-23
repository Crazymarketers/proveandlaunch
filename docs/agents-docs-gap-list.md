# What the agents docs ask for that no stage covers yet

Date: 2026-12-08. Docs only, no code. Waiting for approval before anything is built.

## Sources read

| Doc | Status |
| --- | --- |
| Take2 Teardown and Build Plan for Prove and Launch Run (Dec 7) | **New.** Not in the repo yet. Adds a Hiring pack with its own build prompts H1 to H7. |
| Adding Agents to the Interface: UX Review and Design Prompt (Dec 7, two identical copies) | Being designed in the thread "Redesign the interface for AI agents" (Step 1, design only). |
| Agents Product Design and Build Prompts (three identical .docx copies) | Same text as `docs/agents-product-design.md`, already in the repo (PR 68). |
| `agentic-workforce-blueprint.md` v1.1 | Same as `docs/agentic-workforce-blueprint.md`, already in the repo (PR 68). |

## What is already done or planned (not repeated here)

- Stage 0: gap map, `docs/agents-gap-map.md` (PR 68, approved).
- Stage 1: product switches, sign-up "What are you here for?", branded app (PR 69, approved, not merged).
- Stage 2: agents module core (in progress in its own thread, owns `products/run/agents`).
- Stages 3 to 8: channels, marketplace and specialists, Results engine and billing, Dental pack, cross-product events, pre-pilot review. Queued, exactly as in `docs/agents-product-design.md`.
- The interface redesign (steady frame, spaces, agents space, hiring flow, every role's Home): design in progress.

## A. Gaps no stage or thread covers

### A1. The Hiring pack (from Take2)

None of the queued stages builds anything for hiring. Take2 asks for:

| # | Item | Needs Stage 2 to 5 first? |
| --- | --- | --- |
| H1 | Save Take2 as `docs/hiring-pack-design.md`; plan the pack; read the LICENSE of each of the 13 listed repos and stop if any differs from the table | No |
| H2 | Role templates (questions, follow-ups, weighted rubric, knockout rules, required credentials, languages, voice), versioned. A rules engine where knockouts and thresholds are readable code; borderline goes to a person. Seed: dental assistant, registered nurse, HVAC technician, sales closer | No |
| H2b | Candidate record: one profile per candidate across a client's roles (calls, scores, credentials, messages, outcomes) | No |
| H3 | Voice Screener (inbound 24/7, outbound with consent, AI disclosure) and **scoring as a separate model call**, with quoted evidence per question, Presidio masking and tracing | Yes: agent core (2) and the voice engine adapter (3) |
| H4a | Credential Checker: NPPES NPI registry, OIG exclusion list (LEIE), SAM.gov exclusions, Nursys (once access is confirmed), state boards through the browser worker; proof and expiry attached | Free public sources: no. Browser worker: yes (3) |
| H4b | Talent Sourcer (past ATS applicants, careers page, TheirStack, consented invites), Scheduler for interviews, and ATS sync through a unified ATS API (Merge or Kombo) plus direct Greenhouse and Lever | Yes: agent core (2) and channels (3) |
| H5 | Recruiter workspace in the branded app: ranked shortlist with reasons, call playback with "why this score", one-tap advance, reject only with a person's approval and a reason, candidate timeline | Yes: needs the new interface frame and the specialist role (4) |
| H6a | Fairness checks: pass rates by group, adverse-impact alerts (the four-fifths rule), audit export for clients that must run bias audits (for example New York City's rule) | No (the maths and the export). The group data needs a voluntary self-ID form kept apart from scoring |
| H6b | Hiring results on the Results engine (time to fill, screens per week, recruiter hours, no-show rate, hires kept at 90 days) | Yes: Results engine (5) |
| H7 | Pilot on Baaraku's own hiring (Sales Closer and commission reps), two weeks alongside the current process | Yes: everything above |

Take2 says to run H1 to H7 **after Stages 0 to 5**. So only H1, H2, H2b, the free credential sources in H4a, and the fairness maths in H6a can be built now without waiting for or clashing with Stage 2.

### A2. The controlled learning loop

The blueprint (Phase 3: fixed tests, tracing, rollback) and Take2 both say no agent rewrites itself: each change is proposed, tested against a fixed test set, released to 10% first, approved by a person, and can be rolled back in one click. Stage 2 builds versioned skills, but **no stage builds the propose, test, 10% rollout, approve, roll back loop**, the weekly prediction-versus-outcome report, or Langfuse tracing. This needs Stage 2's versioned skills, so it should be its own stage after Stage 5.

### A3. Building the new interface

The interface thread is **design only**. No stage builds its result: the steady frame and spaces, Sales trimmed from 12 to 6 items, Admin trimmed from 9 to 6, company-wide Results and Approvals on Home, the Agents space pages, the six-step hiring flow and each role's Home. A build stage is needed once that design is approved.

### A4. Two company roles

The UX doc names a **co-admin (department head)** and **front-desk staff** (Home only: hand-offs, approvals assigned to them, the agent's daily summary). Today the roles are owner, marketing_lead, marketing_member and sales. Stage 4 adds the Baaraku specialist only. No stage adds these two roles. Rule 3 applies: only owners assign them.

### A5. User-facing name still "ProveAndLaunch"

PR 69 did not change the name in user-facing text. "ProveAndLaunch" still appears in 25 files in `app/` (page titles, help text such as "Ask ProveAndLaunch support"). The docs say "Prove and Launch". The wordmark's form was left open in the gap map.

### A6. Agent patterns not named in any build prompt

The UX doc lists these as patterns every agent needs. Stage 2's prompt doesn't name them, so they may be missed:

- Undo on reversible actions for a short window.
- Pause per agent **and** company-wide, without losing work.
- "Why did the agent do this?" on every action (the rule, the data and the confidence). Stage 2's evidence log holds the data; nothing shows it.
- Agent identity: a US first name per industry (Lawrence for the dental front desk), editable by the super admin, always labelled "AI agent". This belongs in Stage 4's marketplace.

I suggest passing these to the Stage 2 and Stage 4 threads rather than building them here, because they live in `products/run/agents`.

## B. Where the new docs disagree with the current plan

| # | Topic | Current plan | New doc | Suggested reading |
| --- | --- | --- | --- | --- |
| B1 | Clients per specialist | 25 to 40 (design doc story) | 10 to 15 to start, adjust from real workload (UX doc, "decided") | Use 10 to 15. The UX doc is newer and says it is decided |
| B2 | Product name | Three products: Prove, Launch, Run (decided 2026-12-07; PR 69 uses `run`) | "Agents are part of Prove and Launch, shown as the Agents space. No separate product name." | Keep Prove, Launch and Run for buying and billing; label the space "Agents" in the app. The UX doc's own table says "Agents (Run)" |
| B3 | Voice | Managed voice engine (Retell) for the pilot, open source later (blueprint, design doc, Take2 adds Vapi as an option) | "Reuse the voice integration already built" (UX doc) | Both: RingCentral or Telnyx carries the call (built), and an AI voice engine (Retell) talks. Stage 3 still needs the voice engine adapter |
| B4 | When hiring is built | Recruiting is pack 10, Phase 7, after Dental, Home Services, Property, E-commerce, Legal and Medical (blueprint) | Build the Hiring pack early, first on Baaraku's own hiring, after Stages 0 to 5 (Take2) | Your call. Suggest: Hiring right after the Dental pack (Stage 6), since it reuses the same core and Baaraku is its own pilot |
| B5 | Human in the loop on screening | Hiring capped at Recommend (Stage 2) | Take2 notes Take2 itself has none; we keep a person approving every rejection | No conflict: Take2 agrees with our cap |
| B6 | Fees | Open decision | "Decided after testing" (UX doc) | Record as decided: no fee work until pilots |
| B7 | Countries | Open: US only, or Nigeria too | "US first" (UX doc) | Record as decided: US first |

## C. What I suggest building now, if you approve

Branched from PR 69, with no changes to `products/run/agents`:

1. **H1:** save Take2 as `docs/hiring-pack-design.md`, check every repo's LICENSE, and write the Hiring pack plan.
2. **H2 and H2b:** a new `hiring` module with versioned role templates, the rules engine, the candidate record and the four seed templates. Tables have `tenant_id` and RLS, and changes are audited. Tests are written first.
3. **H4a, free sources only:** NPPES NPI, OIG LEIE and SAM.gov exclusion checks as adapters behind the integrations port, with mock adapters for tests. They are listed on the console only, so provider names stay hidden from businesses.
4. **H6a:** fairness maths (pass rates by group, four-fifths alerts) and an audit export, with tests.
5. **A5:** rename "ProveAndLaunch" to "Prove and Launch" in user-facing text, keeping the wordmark unless you say otherwise.

Later, as their own stages: A2 (learning loop) after Stage 5, A3 (building the new interface) after the design is approved, A4 (co-admin and front-desk roles) with A3, and H3 to H7 after Stage 5.

## Status (2026-12-08)

Approved ("Build the five items now"). Built in this branch: C1 (`docs/hiring-pack-design.md`, `docs/hiring-pack-plan.md`
with the licence check), C2 (`products/run/hiring`, migration `0071_hiring.sql`), C3 (credentials contract and the NPI
registry, OIG and SAM.gov adapters, off until switched on), C4 (`products/run/hiring/fairness.ts`), C5 ("ProveAndLaunch" →
"Prove and Launch" in user-facing text; the PROVEANDLAUNCH® wordmark, the disclaimer wording and database error
messages are unchanged, see the PR).
