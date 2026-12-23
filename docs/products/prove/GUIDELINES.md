# Prove (Research): guidelines

Read `docs/products/shared-rules.md` first. This file adds the rules for Prove.

## What Prove does

A business tests an idea, an ad, a reaction or a market on simulated buyers before it spends money. It writes a brief
(or fills it from its website), approves a focus group of personas grounded in real evidence, runs one of the research
models, and gets one standard `ResearchResult`: scores, quotes, concerns, biases to know about, up to three
improvements with an estimate, and a rerun option. Results hand off to sales (buyer profile, prospect lists, playbook)
and to Learning, which compares each prediction with what really happened.

Product switch: `prove` on `tenants.products`. Permissions start with `research.` (plus `learning.record_signal`);
`platform/identity/entitlements.ts` maps them to Prove.

## The research models

| Model (what a business sees) | `modelType` | Engine (super admin only) |
| --- | --- | --- |
| Ad test | `ad_test` | TinyTroupe |
| Idea test | `idea_test` | Concordia |
| Reaction | `reaction` | MiroFish engine (the separate AGPL engine keeps its own name) |
| Market | `market` | AgentSociety 2, or Mesa |
| (internal only) | `buyer_panel` | demo engine |

A model whose engine service is not configured runs on the demo engine (`products/prove/research/adapters/mock.ts`). A run
keeps the engine it started on, and an engine that says "not configured" fails the run at once; it never quietly
switches to demo data.

## Where the code lives

| Path | What |
| --- | --- |
| `products/prove/research/` | The app side: contract (`ports.ts`), engines (`engine.ts`, `adapters/`), shared research layer (evidence, personas, protocol, checks, validation, limits, outcomes, chat, insights, reruns), media, brief autofill |
| `products/prove/learning/` | Prediction vs reality, track record, real customer language back to personas |
| `products/prove/disclaimer/` | Per-person consent to the AI simulation disclaimer |
| `engines/` | The engine services (Python), each wrapping a pinned upstream project |
| `app/app/research/`, `app/marketing/research/`, `app/marketing/experiments/`, `app/console/research/` | Screens |
| `components/research/`, `components/learning/` | Research components |
| `docs/research-contract.md`, `docs/simulation/`, `docs/multimodal/` | Contract, methodology, evidence quality, limits |

## Rules for Prove

Industry rules (laws, carrier and regulator codes, standards, user complaints to design against), loaded with these
guidelines and re-checked every 90 days by the `industry-research` skill: [`docs/industry/research/RULES.md`](../../industry/research/RULES.md).

1. **Results are simulated research, not facts.** Never present simulated intent as a conversion rate, never promise
   a commercial outcome, never invent a confidence percentage, respondent, source or sales figure. Confidence is
   never "high" for a pure simulation.
2. **Consent first.** Nobody creates or runs an experiment until they have accepted the current disclaimer version
   (`assertCurrentConsent` inside the research transaction). Every result is labelled as AI simulation.
3. **Evidence first, and traced.** Every source gets an id (E1, E2...) with dates. A theme or claim is "Backed by
   evidence" only when it cites a gathered id; otherwise it is "Simulated opinion". Market figures come only from the
   app's own cached World Bank data.
4. **Engines never see links, keys or other businesses.** Engines get titles and snippets, never URLs; links coming
   back are dropped. Engine and model names never reach a business (`businessView()` scrubs them).
5. **A person approves the focus group** (owner or marketing lead) before anything runs. A typed persona is a
   suggestion, not the whole group. No sensitive attribute is ever inferred.
6. **Prompt-injection guards** on everything that reaches an engine: briefs, ad copy, website text, uploaded files,
   online discussions (`ad-guard.ts`, `shared/security/prompt-guard.ts`, `media/facts.ts`).
7. **Online sources only through proper access.** Use official APIs under their terms (Hacker News, YouTube Data API,
   Bluesky, Reddit's commercial Data API once signed). No scraping services. Research uses the business's own country
   and language, not only US sources. Each discussion source is off until its key and flag are set on the console.
8. **Costs.** Show the estimate before a run, hold the credits, settle to the real cost and return the rest. The
   marketing budget is checked before a run. Plan limits cap personas, rounds and active runs.
9. **Uploads** are checked by their real bytes, size-capped, encrypted per business and deleted after 90 days.
10. **Licences.** The MiroFish engine wrapper is AGPL-3.0, the other wrappers Apache-2.0, the app all rights reserved.
    The app never imports engine code (`tests/architecture/engines-boundary.test.ts`). Engine versions are pinned
    (`engines/*/PINNED`) and their licences checked (`engines/scripts/check_licenses.py`).

## Checks for every Prove change

On top of the shared checks:

- `npx vitest run products/prove/tests/research tests/learning products/prove/tests/disclaimer` and, for engine changes, the engine's own Python
  tests and `npm run engines:smoke`.
- **Research standards review:** does the change keep the protocol (evidence first, independent evaluation before
  discussion, adversarial review, interviews, synthesis from participants' own answers)? Are claims traced to
  evidence? Is anything shown as fact that is really simulated? Is the cost estimate still honest?
- **Security:** brief, files and web text are guarded before any model; nothing from one business reaches another
  business's run, persona or memory graph.
- **Proofreading:** results speak plain business language; no engine, model or provider names; AI labels present.

## Standards, accountability, optimisation, learning loop and data safety

These add to sections 7 to 11 of the shared rules.

- **Development:** engine changes are made in the engine's own service (`engines/`) behind the `ResearchEngine`
  contract, with the engine's Python tests and the smoke test. A new research model needs a mock engine first, so the
  app can be tested without it.
- **Accountability:** every run keeps its research record: the brief, the approved focus group and who approved it,
  the evidence ids, the protocol steps, the cost estimate and the settled cost. Persona edits and reruns are audited.
- **Optimisation:** runs and preparation are background jobs, never part of a page request. Evidence and discussion
  results are cached and reused within their keep-until date before anything is fetched again. Unused credits are returned
  when a run settles, so the estimate shown before a run must stay honest; rerun forecasts are corrected from past
  runs (`calibrationFrom`).
- **Learning loop:** a failed run or preparation step goes on the problem list and is shown to the business as a plain
  "this run didn't finish, your credits were returned" message, never a silent stop. Prediction versus real result is
  tracked in Learning, so the models are judged on what actually happened.
- **Data safety:** research tables (`research`, `learning`, `disclaimer` schemas) are in every backup. Uploaded files
  are kept 90 days, then deleted on schedule; deletion is logged.

## History

What was built, when and why. Newest last. Add a line with every change that adds or changes a feature.

| Date | What | Why | PR |
| --- | --- | --- | --- |
| 2026-12-01 | Brief set research as a later phase, after super admin, business and sales | Build the sales core first so research can plug in without rework | - |
| 2026-12-04 | Design: research engines as separate services (TinyTroupe, Concordia, MiroFish engine, AgentSociety) | Each engine has its own language and licence; keeping them out of the app keeps the app's code and licence clean | 42 |
| 2026-12-04 | Research module: `ResearchEngine` contract, standard result, demo engine, background runs (migration 0033) | One result shape whatever engine ran, so screens and sales never depend on an engine | 31 |
| 2026-12-04 | AI simulation disclaimer: per-person consent, labels, Terms page (0034) | People must know results are simulated before they rely on them | 33 |
| 2026-12-04 | Research connected to sales and the Learning loop through events (0035); Learning area screens | Predictions must be checked against real sales results to earn trust | 32, 34 |
| 2026-12-04 | Shared research layer: evidence, personas, focus group approval, protocol, cost control, calibration (0037) | Every model follows the same method, so results are comparable and honest | 38 |
| 2026-12-04 | Idea test on Concordia (replaced Scenario simulation, 0039); Reaction and Market models (0040); Ad test on TinyTroupe (0041) | The four models a business chooses from | 36, 35, 41 |
| 2026-12-05 | Results page, desired-outcome rounds and persona chat (0042); research screens and engines console (0043) | Let a business read, question and act on a result | 39, 40 |
| 2026-12-05 | Marketing budget checked before a research run | Research spend stays within what the owner set | 46 |
| 2026-12-05 | Research AI key entered once on the console; MiroFish engine memory on self-hosted Graphiti and Neo4j, not Zep Cloud | Zep's terms allow training on our data; one key is simpler for the super admin | 47, 52 |
| 2026-12-05 | Engine registry of 16 engines, Mesa as a Market engine, shared protocol for Reaction and Market | Pick the right engine per job and keep licences tracked | 53 |
| 2026-12-06 | Research that sees and listens: media service, video and audio ad tests, files as evidence, smart brief | Ads are images, video and sound, not only text | 57 |
| 2026-12-06 | Fixes from the first real-model engine runs | Four of five engines passed on a real model; fixed what failed | 58 |
| 2026-12-07 | Product renamed: research is "Prove" in Prove and Launch | Three products under one name: Prove, Launch, Run | - |
| 2026-12-08 | Big ad images shrink to fit; plain message when storage is off | Uploads failed with "didn't go through" | 81 |
| 2026-12-08 | Brief filled from a website or business name, with SSRF and injection guards | Writing a brief by hand was the slowest step | 82 |
| 2026-12-08 | Flow fixes: brief kept after the AI notice, files never block, "What's happening" panel, Start again, live progress | The person's live test showed a static screen and lost briefs | 84-87 |
| 2026-12-10 | Grounded personas from online discussion in the business's own country, biases, up to three improvements with estimates, reruns (0080) | Personas should sound like real buyers, and a result should say how to do better | 90 |
| 2026-12-11 | All of the above live (combined deploy, migrations to 0080) | One deploy for every ready update | 91 |
| 2026-12-11 | Typed personas as suggestions, local news, edit people, living table (0081) | Typing "CEO" made every persona a CEO | 92 |
| 2026-12-12 | Learning counts every approve / edit / reject on AI work from sales, marketing and agents (`learning.ai_decisions`, migration 0083, `aiFeedback()`) | Nothing listened to AI decisions, so nobody could see which AI work people trust (AI layer map R6) | 98 |
| 2026-12-14 | Research's AI model calls go through the AI gateway: retried when the provider is busy, stopped when it is paused or failing, logged per business and purpose | One way in for every model call (AI layer map R4, part 2) | 102 |
| 2026-12-18 | MiroFish engine runs move the Neo4j password out of the environment before engine code starts | Engine code and its simulation subprocesses no longer inherit it (security check S-210) | 107 |
| 2026-12-20 | The owner can switch Research and Marketing on or off for each person (Team → person → Services); refused on the server | The owner decides what each person can use, not only their role | 108 |
| 2026-12-21 | Idea test headline uses what people said alone (before discussion); speaking order shuffled every round; results warn when one voice led or everyone answered alike; "How this was done" method statement on results and print; ads made from research can't quote simulated people or state their shares as fact | Industry research (docs/industry/research): groupthink, anchoring, black-box methods and fake testimonials are the field's main failures | 116 |
| 2026-12-21 | The approver sees "How the discussion will run" (warm-up, alone first, rounds, challenge, interviews with their questions, wrap-up) before approving the focus group | Real research buyers sign off the moderator guide as well as the people (docs/industry/research) | 116 |
| 2026-12-21 | Personas gain a profile: their part in the decision, what sets them looking, how they judge options, what they use today and where they find out, each marked "Assumed" when it was a guess; shown on Personas and passed to every engine; migration 0113 | Industry research (IND-014): research practice gives personas these fields and separates data from assumption | 119 |
| 2026-12-21 | The person editor in a focus group edits how each person buys (part in the decision, what sets them looking, how they judge options, what they use today, where they find out); a detail changed there loses its "Assumed" mark, and nobody can mark data as a guess | Industry research (IND-014): the profile was shown but couldn't be corrected before a run | PR 121 |
| 2026-12-21 | Refreshed personas are linked to the sales learning behind them, as designed; the demo engine takes a fixed seed so its tests give the same result every time | Full QA of every role (F-035) and a test that failed now and then on main | migration 0123, QA PR of 21 Dec |
| 2026-12-22 | One menu on every screen with a section per product (Sales, Marketing, Research, Messaging, AI agents, Business); SMS, voice SMS, email and USSD sit under Messaging; the console menu is seven areas and its 22 messaging tabs are five groups (decision 0005) | Owner (22 Dec): each product should have its own menu that everybody understands | PR 127 |
| 2026-12-22 | The menu is five products for everyone, super admin to user: Prove, Launch (sales and marketing), Run, Messaging, Voice, then the shared part. Long products fold into groups, what isn't built is marked Soon, and every entry has a lasting key (decision 0006) | Owner (22 Dec): the same products everywhere, with what each can do under it | PR 129 |
| 2026-12-22 | Every part can be switched on or off at each level: super admin (release for everyone, or one business), reseller, company owner, person; off is refused on the server and stops running jobs. One person can do several jobs, each at a level the owner picks (decision 0007) | Owner: release products as they are completed, and let one person be any mix of departments | migration 0125, `platform/tests/identity/parts.test.ts`, `jobs.test.ts` |
| 2026-12-23 | An over-budget run can be asked for again after a marketing lead turned it down; run, round and rerun charges take the spend lock | The refused request was reused, so the person was told a lead had been asked when nobody had (review of 23 Dec) | 133 |
| 2026-12-23 | Research can be picked up again after a stop or a failure and unused fees come back; each try keeps its own background jobs and stops its own engine run; uploads and typed text survive moving between steps; the library filters and pages; the exported PDF keeps its verdict and score bars; engines wait for a busy AI, see the end of a video ad and file concerns by whole words | Five-product review and its security review: people lost work, credits and trust in the counts | migration 0128, PR of 23 Dec, `products/prove/tests/research/run-recovery.test.ts` |
