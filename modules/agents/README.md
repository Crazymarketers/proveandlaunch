# agents (Run)

Owns schema `agents`. The core of Run, the agents product (Stage 2 of `docs/agents-product-design.md`, gap map
`docs/agents-gap-map.md` section 6), built on the blueprint's architecture (`docs/agentic-workforce-blueprint.md`
sections 3 and 4) and behind the platform's rules: row-level security, server-side permissions, events between modules,
audit in the same transaction.

| File | What it does |
| --- | --- |
| `types.ts` | Autonomy levels (0 Observe … 4 Coordinate), action classes, data sensitivity, channels, the limits a business sets |
| `skills.ts` | The skills registry: versioned, frozen skills (receptionist, scheduling, recall, inbox, reviews, follow-up, reporting) with inputs, outputs, required connections, risk and actions; which skills a result needs |
| `autonomy.ts` | The autonomy engine (pure): ceilings, limits, the unattended-sending hold, earned-autonomy suggestions, step-down |
| `policy.ts` | The policy check before every tool call (pure): consent, quiet hours, jurisdiction, data class (BAA), money |
| `masking.ts` | Presidio masking before any outside model, plus our own second pass; fails closed |
| `planner.ts` | The planner port: our LangGraph service (`services/agents-orchestrator`) or the same plan built in |
| `orchestrator.ts` | The department head: plans, decides each task, acts, defers or hands to a person; the durable job runner |
| `tools.ts` | The tool port Stage 3's channel adapters register behind (`sms.send`, `calendar.book`, …) |
| `memory.ts` | Tenant memory in Postgres with pgvector, every record tagged; retention purge |
| `repo.ts` | Every SQL statement on `agents.*`, including the append-only evidence log and the queue |
| `erase.ts` | Deletion on request, for the privacy module |
| `index.ts` | The commands: hire, autonomy, limits, unattended sending, pause, approvals, undo, "why", consent, platform settings |

## The rules it keeps

- **Auto-send stays off.** You decided on 2026-12-06 that a person approves every send. Every action that sends to a
  person starts at Draft and can't go above it until the owner turns on **unattended sending** for the whole business
  (`setUnattendedSends`, audited). The database refuses it too (`agents.guard_autonomy`). Turning it off pulls every send
  back to Draft at once. Nothing turns it on by itself, and earned autonomy never suggests it.
- **Capped actions.** Money, legal, clinical and hiring actions never go above Recommend, in code and in a table check.
  Approving one means a person does it; the agent never acts on it.
- **Limits win.** Outside the business's hours, channels, money or discount limits, an agent only recommends. A new
  agent gets the strictest limits (no hours, no channels, no money), so nothing acts alone until the owner sets them.
- **Earned, not given.** After 20 clean approvals in a row (no edits, no complaints) the owner is asked whether to raise
  that action one level. A complaint or an error drops it one level at once.
- **Policy before every tool call**, again right before the call after an approval. Health and legal data go only to a
  provider with a signed BAA or a model we host in the US (`agents.provider_compliance`, set by the super admin).
  Personal data goes to an outside model only after Presidio masking; without Presidio it doesn't go at all.
- **Nothing silently dropped.** Every task ends done, done by a person, observed, declined, undone, deferred to a set
  time, or waiting on a hand-off a person can see (Approvals for the owner, the specialist queue for exceptions).
- **Evidence nobody can edit.** Every step records the recommendation, evidence, policy result, approver, tool (input
  as a digest only) and result. `agents.evidence` is append-only by grants and by a trigger that also stops the table owner.
- **Only the owner sees agent data** inside a business (and the system doing scheduled work). Sales and marketing never
  do, by a restrictive policy on every table. Platform staff need an open support session.
- **Agent names.** Each industry has a first name (Lawrence for dental), set by the super admin (`setAgentName`) and
  always shown with "AI agent".
- **Undo** within 30 minutes for actions whose tool can reverse them. **Pause** per agent or company-wide; work waits.
- **"Why did the agent do this?"** (`explain`) is built from the evidence log: the rule, the reasons, the data classes,
  the confidence, the policy checks and who approved.

While Run or a single agent is switched off for a business (`modules/identity/parts.ts`), its waiting jobs stay queued,
untouched, and carry on when it is switched on again.

## Events

`agent.hired`, `agent.autonomy_changed`, `agent.autonomy_suggested`, `agent.stepped_down`, `agent.unattended_sends_changed`,
`agent.paused`, `agent.resumed`, `agent.task_finished` (the Results engine counts these), `agent.policy_blocked`, and
`approval.requested` / `approval.decided` (with `module: "agents"`) for the one approvals inbox. Ids only, never a
number, an email or a patient detail.

## Not built here (later stages)

- Screens: the Approvals page, Agents workspace, autonomy settings and "why" view (Stages 4 and the interface redesign).
- Real tools: phone, text, email, chat, calendar and industry systems register behind `tools.ts` (Stage 3). Until then
  a task needing one waits on a single "not connected yet" hand-off per tool.
- Company staff and specialist roles (Stage 4) join `run_roles` on every table.
- Baseline mode and results (Stage 5) read `agent.task_finished` and level 0.
- Memory is free text: a deletion request clears consent records and task targets, but not free-text memory, which
  has its own retention. Embeddings wait for a US self-hosted embedder.
- A production host for the LangGraph service and Presidio, and BAA-covered hosting before any real patient data.
