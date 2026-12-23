# How the AI layer connects every product: map and recommendations

Written 2026-12-12 from a read of `main` at `dcac75d`. **Status: approved by the owner 2026-12-12 (whole plan, in
order).** R4 (gateway, ledger, keys) and R9 (job queue) still wait for the owner's OK before they go live.

Why this page exists: the owner asked (1) whether the AI that drafts texts, summarises calls, writes reports and runs
on autopilot has its own rules file, (2) whether research, marketing and sales all feed it and listen to it, and (3) for
one map of how every part talks to every other part, with the best-practice structure to aim for.

## Short answers

1. **There is no rules file for the AI layer.** The four product guideline files cover Prove, Launch, Marketing and Run,
   and `shared-rules.md` has five AI bullets spread across Design, Security and Accountability. The sales assistant and
   sales Autopilot (`platform/ai`) are filed under Launch; the agents (`products/run/agents`) under Run; the research model
   calls under Prove. Nobody owns "the AI" as one thing. The file is now
   [`docs/products/ai-layer/GUIDELINES.md`](products/ai-layer/GUIDELINES.md), loaded by the AI folders' `CLAUDE.md`.
2. **Partly. Today there are three separate AI stacks, and they don't listen to each other.** Research feeds sales
   through events and sales feeds learning, which feeds research back. But the sales AI never reads the approved
   research playbook, learning never hears whether a person accepted or rejected an AI draft, nothing listens to the
   agents' events, and Marketing has no AI of its own yet. Details in Part 3.
3. The map is Part 2. The recommended structure is Part 4: one shared AI layer (one gateway, one guard, one autonomy
   vocabulary, one approvals inbox, one feedback event) that every product calls, built in five small steps.

## Part 1: What "the AI layer" is today

| What the owner sees | Where it lives | Model and key | Guard | Who approves | Billed |
| --- | --- | --- | --- | --- | --- |
| Call prep, follow-up email and reply drafts, meeting notes summary | `platform/ai/index.ts` | Anthropic, Worker secret `ANTHROPIC_API_KEY` (`platform/ai/model.ts`), demo writer otherwise | `platform/ai/guard.ts` fence + `check.ts` (sources cited, schema, contact details scrubbed) | The rep (`ai.draft_approved`) | Ledger op `ai`, per saved answer |
| "Listens to calls": summary after a recorded call | Telnyx/RingCentral transcribe after the call → `call.transcribed` → consumer `ai.call-summaries` → `runCallSummaries()` | Same as above | Same | The rep (`approveCallSummary`) | Ledger op `ai_summary` |
| Sales Autopilot: follow-up emails, **SMS** and SMS replies, meeting proposals, stage changes, reassignments | `platform/ai/autopilot.ts`, `runAutopilot()` every cron tick | Same as above | Same, plus locked rules (consent, STOP, daily caps) | A person, always (auto-send off since 2026-12-06) | Through the assistant |
| Hot leads | `platform/ai/hot.ts` | None: rule-based score | n/a | n/a | Free |
| Research: brief autofill, use-case reader, panel plan, discussions, live personas, persona chat | `products/prove/research/llm-json.ts` (`askJson`) and 6 callers | OpenAI-compatible endpoint set on the console card "Research AI model", key in the vault as `research_llm` | Imports `cleanText`/`neutralize` from `platform/ai/guard.ts` | Marketing lead for anything that leaves research | Research ledger ops, run budget via marketing |
| Research engines (ad, idea, reaction, market tests) and the media service (images, video, audio) | Python services in `engines/` | Same `research_llm` key, sent per run (`LLM_MODE=app`) | Engine-side fencing; app guards inputs | Marketing lead | Research ledger ops |
| Agents (Run): planning, receptionist, scheduling, recall, inbox, reviews, follow-up, **reporting** | `products/run/agents` (orchestrator, planner, policy, masking, memory) + `services/agents-orchestrator` (LangGraph) | Planner sees no personal data; outside models only after Presidio masking | `policy.ts` before every tool call, `masking.ts` (fails closed) | The owner in Approvals; specialists for exceptions | **Not billed yet** (Results engine, Stage 5) |
| Learning: prediction vs reality, accuracy, owner summary | `products/prove/learning` | None: maths only | n/a | n/a | Free |
| Automatic bug fixer | `platform/ops` (problem list, gate) + a scheduled Claude task outside the app | Outside the app | `platform/ops/gate.ts` | The owner for anything protected | n/a |

So "the AI" is really **three model stacks** (sales assistant, research model, agents) with **two prompt-injection
guards** (`ai/guard.ts` and agents' masking), **two autonomy ladders** (Autopilot's Off / Suggest / Approve / Auto and
the agents' Observe … Coordinate, levels 0–4) and **three places a person approves AI work** (the Autopilot queue, the
Marketing approvals inbox, and the agents' `approval.requested` hand-offs).

## Part 2: The map

### 2.1 Layers

```
 Browser ─► proxy.ts ─► app/ (pages, server actions; requireActor, no SQL)
                           │
                           ▼
 ┌──────────────────────── modules/ (one Postgres schema each; assertCan + audit + outbox in one transaction) ──────────────┐
 │  Products                                                                                                                │
 │   Prove:     research ── learning ── disclaimer            Launch: sales ── ai (assistant + Autopilot) ── payments      │
 │   Marketing: marketing ── ads                              Run:    agents ── hiring                                     │
 │  Platform                                                                                                                │
 │   identity · business · billing (one ledger) · admin (console, price book) · integrations (one port per capability)     │
 │   privacy (opt-outs, 30-day deletion) · ops (problem list, fixer gate)                                                  │
 └──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┘
          │ shared/db: withTenant / withPlatform / withSystem (signed context, forced RLS, role proveandlaunch_app)
          │ shared/events: publish() into platform.events_outbox in the same transaction → dispatchEvents() → consumers
          │ shared/security: audit, crypto (per-purpose keys), request context
          ▼
 Postgres (Supabase via Hyperdrive) · R2 (ad images, media, backups) · Services: engines/ (research), engines/media,
 services/agents-orchestrator (LangGraph), services/assistant (Presidio, Chatwoot, LiveKit …)
 Outside providers only through platform/integrations ports (data, outreach, calling, texting, calendar, mail, payments)
```

### 2.2 Who calls whom (exported functions, counted imports)

| Module | Calls into |
| --- | --- |
| sales | identity, integrations, privacy, billing, admin, payments |
| ai | **sales** (lead facts), identity, billing, integrations, admin (price book) |
| research | identity, **ai (guard only, 14 files)**, billing, integrations, admin, disclaimer, **sales (audience facts)**, marketing (budget, approvals) |
| learning | research, identity, billing, admin |
| marketing | identity, sales (outcome labels) |
| ads | identity, billing, research, marketing |
| agents | identity, privacy, integrations |
| hiring | integrations, identity |
| privacy | identity, sales, integrations, **agents (erase)** |
| integrations | identity, privacy, billing, admin |
| admin, business, billing, ops, payments, disclaimer | identity and each other only |

No module runs SQL on another module's schema (checked by grep for `marketing.`, `agents.`, `hiring.` too, which the
boundary test does not yet cover; see R1).

### 2.3 Events: who publishes and who listens

145 event types are declared in `shared/events/contracts.ts`. 32 have a listener; the rest are a record only (that is
fine for audit-style events like `user.invited`). The ones that matter for the AI layer:

```
 integrations ── call.transcribed ────────────────► ai (call summary for the rep)
 integrations ── call.completed, text.received ───► sales (timeline)
 integrations ── email.*, sequence.*, unsubscribe ► sales (timeline)
 research ────── research.buyer_profile.approved ─► sales (draft list + playbook) ─► learning
 sales ───────── lead/call/email/meeting/outcome/deal events ─► sales.research consumer ─► sales.lead_signal,
                 sales.objection_heard ──────────────────────────────────────────────► learning
 ads ─────────── ad.draft_created ─► marketing (approval inbox) ─ marketing.approval_decided ─► ads
 ads ─────────── ad.results_reported ─► learning
 learning ────── learning.grounding_updated ─► research (personas use real customer words)
 research ────── research.experiment_completed, research.personas_refreshed ─► learning
 payments ────── payments.invoice_paid/failed ─► sales        billing ── billing.invoice_paid ─► billing (receipt)

 ai ──────────── ai.suggestion_created, ai.draft_approved, ai.draft_rejected ─► (nobody)
 agents ──────── agent.*, approval.requested, approval.decided ─────────────────► (nobody)
 learning ────── learning.accuracy_updated ──────────────────────────────────────► (nobody)
 hiring ──────── hiring.* ───────────────────────────────────────────────────────► (nobody yet; Scheduler later)
```

Delivery: `dispatchEvents()` runs each consumer inside the event's own business (RLS applies), keeps a cursor per
consumer, and parks an event after 5 failures. It runs on the cron tick, after webhooks, and again after call summaries
and research jobs finish.

### 2.4 Background jobs (one cron, `app/api/jobs/run/route.ts`, every few minutes)

In order: provider key checks and credit sync → calendar sync → mailbox replies → saved signal searches → partner
sign-in renewal → Stripe retries → privacy deadlines → alerts → **events** → **call summaries** → **Autopilot** →
**research runs** → ad image purge → **media analysis** → **smart brief** → media and discussion purges → **agent
planning** → **agent jobs** → agent memory purge → events again. Each step that fails goes on the ops problem list.
All of it runs in one Worker request, so a slow AI step delays every step after it (see R6).

### 2.5 Data and integrations

- Each module owns one schema with forced RLS; `platform` holds the outbox, cursors, failed jobs and the audit log.
- Keys: the vault (`integrations`, encrypted per purpose) for provider and research-model keys; Worker secrets for
  `ANTHROPIC_API_KEY`; service tokens for LangGraph and Presidio in the vault.
- Every provider sits behind one port in `platform/integrations/ports/` with mock, timeout, retries and a circuit
  breaker. **The AI model providers are the exception:** the Anthropic adapter lives in `platform/ai/adapters`, the
  research model client in `products/prove/research/llm-json.ts` with its settings in `platform/integrations/research-model.ts`,
  and the engines call the model themselves.

## Part 3: Gaps found

| # | Gap | Why it matters | Evidence |
| --- | --- | --- | --- |
| G1 | No rules file for the AI layer | Rules for AI are split over four product files and five shared bullets; a change to one stack can't see the others' rules | `docs/products/*` |
| G2 | Three model stacks, three keys, three clients | Three places to rotate keys, set limits, log cost and fix a provider outage; the research one has no fallback model, the sales one has no per-business budget | `ai/model.ts`, `research/llm-json.ts`, engines' `llm.py` |
| G3 | The shared prompt-injection guard lives inside the Launch module | Research imports `platform/ai/guard.ts` from 14 files, so a sales change can break research; agents use a different guard (Presidio) | import table 2.2 |
| G4 | **Sales AI doesn't read the research playbook** | The approved objections and messaging from research reach the rep's screen but not the drafts the AI writes for them | `LeadFacts` in `sales/assistant.ts` has no playbook |
| G5 | **Nobody learns from AI drafts** | `ai.draft_approved` / `ai.draft_rejected` and every `agent.*` event have no listener, so learning can't tell which AI wording works, and the earned-autonomy idea can't use sales history | 2.3 |
| G6 | Two autonomy ladders with different words | Owners meet Off/Suggest/Approve/Auto in Sales Autopilot and Observe…Coordinate in Agents for the same idea; the agents-interface review also found this | `ai/autopilot.ts`, `agents/types.ts` |
| G7 | Three approval places | The Autopilot queue, the Marketing inbox and agents' hand-offs are separate; `approval.requested` was designed as the one inbox but only agents publish it and nothing reads it | contracts.ts comment, 2.3 |
| G8 | Call "listening" is after the call only | Summaries need the provider's transcript; there is no live coaching during the call (fine for now, but name it so nobody assumes it exists) | `integrations/telephony.ts` |
| G9 | Marketing has no AI of its own | Ad copy comes from the research ad model; SMS campaigns (next) will need drafting, and must reuse the shared layer rather than add a fourth stack | `products/launch/marketing` |
| G10 | Agents' work isn't billed and the sales assistant has no budget cap | Rule 3.1 (one ledger, hold then settle) isn't met for agents yet; only research checks a budget | `agents` imports no billing |
| G11 | Boundary test misses three schemas | `marketing`, `agents`, `hiring` aren't in `SCHEMAS`, so a cross-module query into them would pass the test (none exists today) | `tests/architecture/module-boundaries.test.ts` |
| G12 | One cron request runs every AI job | A slow model call delays alerts, events and privacy work behind it, and a Worker request has a time limit | 2.4 |
| G13 | `docs/architecture.md` is out of date | No agents, hiring, ops, payments or the AI layer | that file |

What already follows best practice and should stay: the transactional outbox and per-consumer cursors; RLS on every
tenant table with the signed context; payloads that carry ids, never personal data; one port per provider for
everything except AI; drafts that wait for a person; citations checked before an AI answer is shown; masking that fails
closed; the append-only evidence log.

## Part 4: Recommended structure

The aim: **one AI layer that every product calls, and that listens to and teaches every product through events.**
It stays a module inside the same app (a modular monolith is right at this size); no new service is needed.

```
                     ┌──────────── platform/ai (the AI layer, platform-owned) ────────────┐
 Prove (research) ──►│ gateway: one model port, adapters per provider, keys in the vault │──► model providers
 Launch (sales)   ──►│ guard: fence, neutralise, mask (Presidio), check answers          │    (through integrations
 Marketing        ──►│ autonomy: one ladder, one policy check, auto-send off             │     rules: timeout, retry,
 Run (agents)     ──►│ approvals: one inbox for every AI draft                           │     breaker, mock)
                     │ ledger hold → settle per call; per-business AI budget             │
                     │ evidence: who asked, which model, sources, who approved           │
                     └─────────────┬─────────────────────────────────────────────────────┘
                                   │ ai.draft_decided, ai.output_recorded (ids only)
                                   ▼
                            learning ─► research (grounding) ─► sales playbook ─► ai prompts
```

| # | Recommendation | Fixes | Size |
| --- | --- | --- | --- |
| R1 | Add `marketing`, `agents`, `hiring` to the boundary test. **Done 2026-12-12** | G11 | Tiny, test only |
| R2 | **Done 2026-12-12.** Adopt the AI layer guideline (`docs/products/ai-layer/GUIDELINES.md`), load it from `platform/ai`, `products/run/agents`, `products/prove/research` and `engines` `CLAUDE.md` files, refresh `docs/architecture.md` | G1, G13 | Docs only |
| R3 | Move the guard to `shared/security/prompt-guard.ts`, one security helper every product imports (later the agents' masking sits beside it), so research stops reaching into a sales file. **Done 2026-12-12**, with an architecture test | G3 | Small refactor, no behaviour change |
| R4 | **Part 1 done (2026-12-13):** `platform/ai/gateway.ts` `ask(model, purpose, ctx, request)` runs every live sales-writer call (assistant, Autopilot, call summaries) through the provider runtime via `platform/integrations/llm.ts`: deadline, retries, breaker, console pause, incidents and a call-log row per business and purpose. **Part 2 done (2026-12-14):** research's `askJson` (brief read and autofill, use case, panel plan, discussions, personas) goes through the same gateway, logged per business and purpose. **Part 3 built (2026-12-14, owner chose "owner sets it, no cap by default"):** the owner's monthly AI cap on Billing (`platform/billing/ai-cap.ts`, migration 0087), checked before every paid AI draft and call summary. The credit hold is not needed while AI drafts have a fixed price-book price (charged once, after a checked answer, in the same transaction). **Still to do:** ledger hold, fallback model, console model choice. Full step: one model gateway: `platform/ai/gateway.ts` with `generate({ purpose, tenantId, prompt, schema })`; adapters for Anthropic and the OpenAI-compatible research endpoint behind it, both keys in the vault; per-purpose model choice on the console; timeout, retry, breaker, mock and a fallback model in one place; ledger hold → settle on every call; per-business monthly AI budget. Research's `askJson` and the sales writer become callers. Engines keep receiving the key per run from the gateway | G2, G10 | Medium; one PR per caller |
| R5 | **Done 2026-12-12.** Feed research into sales AI: pass the approved playbook for the lead's list into `LeadFacts` as fenced, cited sources | G4 | Small |
| R6 | **Done 2026-12-12** (migration 0083). Close the feedback loop: the existing decision events carry `via` and `edited` (no second event type); learning consumes `ai.draft_approved`, `ai.draft_rejected`, `marketing.approval_decided` and `approval.decided` into `learning.ai_decisions` and counts accept / edit / reject per source and purpose (`aiFeedback()`, owner only). Agents' earned autonomy reads the same counts in R7 | G5 | Small–medium |
| R7 | One autonomy ladder with the words the interface review proposed (Watch, Suggest, Draft, Act within limits); Autopilot maps its four levels onto it; one policy check (`agents/policy.ts` lifted into the layer) runs before any send from any product | G6 | Medium, needs the owner's choice of words |
| R8 | One approvals inbox: every module publishes `approval.requested` (already in contracts, extend `module` beyond `"agents"`); the inbox reads them; Marketing approvals and the Autopilot queue become views of it | G7 | Medium, needs screens |
| R9 | Split the cron: keep the quick steps in the request; move model calls (summaries, Autopilot, research, brief, agents) to a queue (Cloudflare Queues) so one slow call can't hold up the rest | G12 | Medium |
| R10 | Marketing SMS drafting, when built, calls the gateway and uses the shared approvals inbox; no fourth stack | G9 | Rule for later |

Order: R1 and R2 first (no risk), then R3, R5 and R6 (small, high value), then R4, then R7–R9 (each needs screens or
the owner's choice). Each is its own pull request with tests first. R4 and R9 touch billing and keys, so they get a
`security-officer` review and wait for the owner's approval under shared rule 10.4.

## What wasn't checked

- The Python engines' internal prompts and guards were not read line by line.
- No live calls were made; costs and timings are not measured here.
- Hiring's AI use is deterministic scoring today; it was mapped but not reviewed.
