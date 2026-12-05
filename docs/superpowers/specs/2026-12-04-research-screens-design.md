# Research screens and permissions: design and plan

Thread "Build the research screens and permissions", 2026-12-04. Branch `claude/project-thread-k36aw2`, built on PR 32's
branch (which is on PR 31, the research module).

## Source of truth

- The person's request in the thread (super admin, owner, research workspace, sales, tests).
- `docs/redesign-spec.md` is cited by the request but **does not exist** in either repo, on any branch, in the project
  files or in the person's local `MiroFish-Design-Dev/docs`. This build follows the canvas instead; anything the spec
  changes is a follow-up.
- Canvas (keep the design exactly): the "Research department" block of `flow-client-05-ideas` / `Ideas.dc.html` (model
  cards: Ad, Idea, Reaction, Market; results table), `Results.dc.html`, and the console's existing page pattern for the new
  super admin pages (no new console design exists for engines, usage or limits).

## Roles

The CMO role is being replaced by `marketing_lead` / `marketing_member` (thread "Replace CMO with a Marketing department",
branch `claude/project-thread-7lpang`, migration 0034). Until it lands this branch uses `cmo` wherever that thread's
mapping says lead or member; on rebase only the role lists in `RULES` change.

| Permission | Who | Used for |
| --- | --- | --- |
| `platform.research` (new) | super admin | Engines page, usage by business, plan limits, engine on/off, rollback |
| `research.workspace` (PR 31) | owner, cmo (→ owner, lead, member) | model picker, wizard, progress, library, compare |
| `research.owner_summary` (PR 32) | owner | research overview |
| `playbooks.read` (PR 32) | owner, cmo, sales | Playbook panel on leads and lists |

Sales has no research navigation, and every research function refuses a salesperson on the server (and RLS `no_sales`).

## What gets built

### Super admin (`/console/research`, new nav item "Research engines")

- **Engines**: one row per engine (TinyTroupe, Concordia, MiroFish engine, AgentSociety 2, plus the mock while it routes
  models). Status (on/off), health (from the engine service's `/health` when `RESEARCH_<KEY>_URL` (the adapter's own variable) is set, else
  "Not connected"), pinned version, previous version, queue length, average run time, failure rate and cost per run over
  the last 30 days. Actions: turn off / on (with a reason, audited), roll back to the previous pinned version (audited).
- **Usage by business** (this month, selectable month): experiments, tokens, cost, credits charged, margin
  (credits × credit value − cost).
- **Plan limits** per plan: max experiments per month, max personas, max rounds, max ads per Ad test. Experiments per month
  is enforced in `research.createExperiment`; the others are exported as `research.planLimitsFor(q)` for the shared
  research layer and the Ad test adapter to enforce.
- **Turned-off engine**: `createExperiment` and `run` refuse models routed to it with a plain message (no engine name).
- **Failed runs alert the super admin**: every failed run raises a console alert (kind `research_failure`, deduplicated
  per engine per hour), delivered by the existing Slack/email alert channel.

### Owner (`/app/research`, owner nav "Research")

Research overview: experiments run (this month and all time), research credits used, and the outcomes that turned into
revenue (from `learning.ownerSummary` and `learning.experimentFunnel`, PR 32). Links: "Assign marketing roles" (Team) and
"Set the monthly research budget" (Marketing thread's budget screen).

### Research workspace (`/marketing/research`, `/marketing/experiments`, inside the Marketing thread's shell)

- **Model picker** (`/marketing/research`): the four design cards, each with its plain question: Ad (What should we
  say?), Idea (What should we build?), Reaction (What happens if we act?), Market (Where should we grow?).
- **New experiment wizard** (`/marketing/research/new?model=…`): Brief → Audience → Inputs (model-specific) →
  Personas (review and approve; the shared research layer thread supplies the persona builder and approval; until it
  lands this step shows the audience summary and the run builds personas) → Cost estimate (shared layer; until it lands,
  the plan limits and "Credits are charged when research billing is switched on") → Run. Drafts are saved at step 1.
- **Live progress** (`/marketing/experiments/[id]`): the protocol stages (building personas, independent evaluation,
  group discussion, adversarial review, interviews, synthesising) with the current one marked, percent, cancel, and on
  completion a link to the results page (results thread: `/marketing/experiments/[id]/results`).
- **Library** (`/marketing/experiments`): every experiment, search by brief, filter by model and status, and compare two
  or three complete experiments side by side (verdict, confidence, top option, top objection, best segment, top
  recommendation).

### Sales

- No research navigation (checked by test).
- **Playbook panel** on the lead page and the lists page: buyer profile (who to target), top objections with suggested
  answers, approved messaging, from approved playbooks only (`sales.approvedPlaybooks`). A lead from a research list shows
  that list's playbook; otherwise all approved playbooks. Migration adds `buyer_profile` to `sales.playbooks`, filled when
  the draft is built. No experiment, model or score reaches sales.

## Database (migration 0043, numbered clear of the other research threads)

- `research.engines` (platform): key, enabled, pinned_version, previous_version, disabled_reason, updated_by, updated_at.
- `research.plan_limits` (platform write, signed-in read): plan_key, max_experiments_month, max_personas, max_rounds,
  max_ads_per_test.
- `sales.playbooks.buyer_profile jsonb`.
- `admin.security_alerts` kind check gains `research_failure`.

## Tests first

- Permission matrix: every research function and console function × super admin, owner, cmo, sales: allowed or 403.
- Sales gets `ForbiddenError` from every research workspace and overview function; pages under `/marketing` and
  `/console/research` refuse with 403.
- A CMO in business A never sees business B's experiments: list, status, results, compare, progress (app and RLS).
- Engine off → create and run refused; back on → allowed. Rollback swaps versions and is audited.
- Monthly experiment limit enforced; failed run raises one alert.
- Playbook panel data: sales sees approved playbooks only, never drafts or research data.

## Not in this build (owned by other threads)

Results page, desired outcome and persona chat; persona library and approval; cost estimate and charging; department
budget, approvals and the workspace shell; Learning; engine accuracy in the console.
