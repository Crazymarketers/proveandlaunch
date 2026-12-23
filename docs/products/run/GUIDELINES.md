# Run (AI agents): guidelines

Read `docs/products/shared-rules.md` first. This file adds the rules for Run.

## What Run does

A business "hires" AI agents that do routine work for it (reception, scheduling, recall, inbox, reviews, follow-up,
reporting, hiring screens) under limits the owner sets. Every agent is labelled as an AI agent, starts by observing,
earns autonomy from a clean track record, and records every step in an evidence log nobody can edit. The owner sees
approvals, results and "why did the agent do this?". Industry packs (Dental first, the Hiring pack) bundle skills.

Product switch: `run` on `tenants.products` (plain name "AI agents"). Permissions: `run.workspace`, `run.manage`,
`run.approve`; `platform.agents` for the super admin. Branded (white-label) apps and custom domains are part of Run's
Stage 1.

## Where the code lives

| Path | What |
| --- | --- |
| `products/run/agents/` | Autonomy engine, skills registry, policy check, masking, planner, orchestrator, tool port, memory, evidence |
| `products/run/hiring/` | The Hiring pack: role templates, deterministic scoring, credential checks, fairness reports, erasure |
| `services/agents-orchestrator/` | Stateless LangGraph planner (FastAPI); the app has a built-in planner fallback |
| `app/app/{today,agents,approvals,results,specialist}/` | Run screens (owner, Run switched on) |
| `docs/agents-product-design.md`, `docs/agents-gap-map.md`, `docs/agentic-workforce-blueprint.md`, `docs/hiring-pack*.md` | Design, gap map, blueprint |

## Rules for Run

1. **Auto-send stays off.** Every action that sends to a person starts at Draft and stays there until the owner turns
   on unattended sending for the whole business (audited, refused by the database while off). Nothing turns it on by
   itself, and earned autonomy never suggests it.
2. **Capped actions.** Money, legal, clinical and hiring actions never go above Recommend; a person does them.
3. **Earned, not given.** 20 clean approvals in a row before the owner is asked to raise one level; a complaint or an
   error drops it one level at once.
4. **Policy before every tool call**, and again right before the call after an approval: consent, quiet hours,
   jurisdiction, data class, money limits.
5. **Health and legal data** go only to a provider marked BAA-signed or a self-hosted model. Supabase free and
   Cloudflare have no BAA, so no real patient data until hosting changes.
6. **Personal data is masked** (Presidio plus our own pass) before any outside model; without masking it does not go.
7. **Evidence nobody can edit.** Every step records recommendation, evidence, policy result, approver, tool input
   digest and result in the append-only `agents.evidence`.
8. **Only the owner sees agent data** inside a business. Sales and marketing roles never do. Platform staff need an
   open support session.
9. **Hiring is fair and explainable.** Scoring is deterministic rules the owner approves in plain sentences; the
   engine never rejects (strongest answer is "recommend reject"); a rejection needs a person and a reason;
   protected characteristics are refused in templates; fairness reports hide groups under 5.
10. **Agents are tested against prompt injection** directly and through the emails, pages and documents they read.

## Checks for every Run change

On top of the shared checks:

- `npx vitest run products/run/tests/agents products/run/tests/hiring` and, for the planner service, its Python tests
  (`services/agents-orchestrator/tests`).
- **Autonomy review:** can any path send, spend or delete above the level the owner allowed? Is the evidence log
  written for every step?
- **AI safety review** (OWASP Top 10 for LLM applications): injection through inputs and tools, data leaving the
  business, masking before outside models, BAA rule for health and legal data.
- **Proofreading:** agents always shown as "AI agent"; "why" explanations in plain words.

## Standards, accountability, optimisation, learning loop and data safety

These add to sections 7 to 11 of the shared rules.

- **Development:** every agent tool is added with its policy check, its autonomy cap and its injection test before it
  can be called. The planner service (`services/agents-orchestrator`) stays stateless and has a built-in fallback.
- **Accountability:** the append-only evidence log records every step: what the agent recommended, the evidence, the
  policy result, who approved it and what happened. An agent never approves its own work.
- **Optimisation:** agent steps run as background jobs with timeouts; model calls go through the credit ledger so each
  business's agent cost is visible; memory is kept only for its retention period.
- **Learning loop:** a failed step, a refused policy check or a complaint drops the agent one autonomy level at once and
  goes on the problem list; the owner sees why in plain words before anything runs again.
- **Data safety:** agents and hiring data are in every backup, and the restore check covers the `vector` column used for
  agent memory. Evidence rows are never changed or deleted by the app.

## History

What was built, when and why. Newest last. Add a line with every change that adds or changes a feature.

| Date | What | Why | PR |
| --- | --- | --- | --- |
| 2026-12-06 | Personal assistant tools from the Baaraku blueprint on Console → Integrations | First agent tools, kept on the super admin side | 66 |
| 2026-12-07 | Product renamed Prove and Launch with three products: Prove, Launch and Run (agents) | Agents become a product of their own | - |
| 2026-12-07 | Stage 0 gap map of the agents product (docs only), approved the same day | Know what exists and what's missing before building | 68 |
| 2026-12-07 | Stage 1: product switches (Prove, Launch, Run), product choice at sign-up, branded apps, "Powered by" shown by default (0068) | Sell each product on its own and let businesses use their own brand | 69 |
| 2026-12-08 | Stage 2: agents module core (0069, needs pgvector); unattended sends off by default | The engine every agent runs on, with safety first | 70, landed via 91 |
| 2026-12-08 | Hiring pack core: templates, deterministic scoring, credential checks, fairness reports (0071) | First industry pack; hiring needs fairness by design | 72, landed via 91 |
| 2026-12-08 | Run's plain name becomes "AI agents" | The person's own words for the product | 78, landed via 91 |
| 2026-12-11 | All of the above live (combined deploy, migrations to 0080) | One deploy for every ready update | 91 |
| 2026-12-22 | The menu is five products for everyone, super admin to user: Prove, Launch (sales and marketing), Run, Messaging, Voice, then the shared part. Long products fold into groups, what isn't built is marked Soon, and every entry has a lasting key (decision 0006) | Owner (22 Dec): the same products everywhere, with what each can do under it | PR 129 |
| 2026-12-22 | Every part can be switched on or off at each level: super admin (release for everyone, or one business), reseller, company owner, person; off is refused on the server and stops running jobs. One person can do several jobs, each at a level the owner picks (decision 0007) | Owner: release products as they are completed, and let one person be any mix of departments | migration 0125, `platform/tests/identity/parts.test.ts`, `jobs.test.ts` |
| Next | Agent channels, marketplace and dashboards, Results engine and billing, Dental pack, cross-product events, pre-pilot review | Approved build order, one stage at a time | - |
