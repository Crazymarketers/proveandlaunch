# Marketing department (replaces CMO): plan

Status: **waiting for approval.** Nothing below is built yet.

Ask (Ajibola, 2026-12-04): replace the CMO role with a Marketing department: two roles, an approvals workflow,
a monthly research budget, a marketing workspace, notifications, summarised sales insight only, migrate CMO users,
and server-side permission tests for every action, including a member approving their own work (blocked).

`docs/redesign-spec.md` does not exist on any branch of the repo or in the project files, so this plan follows the
message itself and `docs/master-build-agent.md`. If that spec is somewhere else, I'll fold it in.

## 1. What exists

- `cmo` is a role in code and the database (`identity.users.role`, `identity.invitations.role` check constraints,
  `Role` type in `platform/identity/permissions.ts`, `shared/events/contracts.ts`). Its only permissions are
  `business.read_own` and `research.workspace`.
- No CMO screens. Owners can only invite Sales (`platform/business/commands.ts`: "Only the Sales role can be invited for now").
- `canAssignRole` already enforces: nobody changes their own role, only owners assign non-owner roles, only super admin assigns owners.
  A database trigger blocks self role changes too.
- Research module PR #31 (unmerged) gives `research.workspace` to owner + cmo and blocks sales in RLS (`no_sales` policy).
- Credits live in `billing.credit_ledger`, reachable through `platform/billing/ledger.ts`.
- Sales outcome tags (`interested`, `too_expensive`, `not_now`, `wrong_fit`) live on `sales.activities` and `sales.leads.last_outcome`.
- RLS restricts the `sales` role to its own leads (`app.is_sales()`, migration 0031). **Gap:** a CMO today passes tenant RLS on
  `sales.*` and `integrations.calls`, so only app code stops a CMO reading individual calls and emails.

## 2. What is missing

Roles, approvals, budget, notifications, workspace shell, playbooks, aggregated sales insight, CMO migration, database
guard that keeps marketing out of individual sales records.

## 3. What we build next

### 3.1 Roles and permissions (published first, so parallel threads can build on them)

`Role = "super_admin" | "owner" | "marketing_lead" | "marketing_member" | "sales"`. Display names: **Marketing lead**, **Marketing member**.

Helpers exported from `platform/identity/permissions.ts`:
`MARKETING_ROLES`, `isMarketing(role)`, `isMarketingLead(role)`, `roleLabel(role)`, plus the permissions below.

| Permission | owner | marketing_lead | marketing_member | sales |
|---|---|---|---|---|
| `marketing.workspace` (open the workspace, Research, Experiments, Personas, Campaigns, Learning) | ✓ | ✓ | ✓ | |
| `research.workspace` (run research; same key PR #31 uses) | ✓ | ✓ | ✓ | |
| `marketing.submit` (send work for approval) | | ✓ | ✓ | |
| `marketing.approve` (approve, reject with note, edit and approve) | ✓ | ✓ | | |
| `marketing.budget.read` (see what's left) | ✓ | ✓ | ✓ | |
| `marketing.budget.set` (monthly research credits) | ✓ | | | |
| `marketing.insight` (aggregated sales outcomes) | ✓ | ✓ | ✓ | |
| `playbooks.read` (approved playbooks and buyer lists) | ✓ | ✓ | ✓ | ✓ |
| `team.manage` (assign marketing lead / member / sales) | ✓ | | | |
| `sales.workspace` | ✓ | | | ✓ |

Owners can always approve (decided 2026-12-04).

Role assignment: owners can make anyone in their business a Marketing lead, Marketing member or Sales, and can have several
leads. Owners can now invite Marketing lead and Marketing member, not only Sales. Self-change stays blocked in code and in the trigger.

### 3.2 Approvals (new `marketing` module, `products/launch/marketing`, schema `marketing`)

- `marketing.approvals`: tenant_id, kind (`ad_copy`, `buyer_profile`, `campaign_draft`, `extra_paid_round`, `over_budget_run`),
  title, payload (jsonb, size-capped), submitted_by, status (`pending`, `approved`, `rejected`, `withdrawn`), decided_by,
  decision_note, edited (bool), experiment_id (nullable, links to research), credits (for paid rounds), timestamps.
- `marketing.approval_events`: append-only history of every submit, edit and decision (who, when, before/after payload hash).
  Plus an audit log entry in the same transaction for every decision.
- Rules, enforced in the module **and** in the database:
  - Members and leads submit. Leads and owners decide.
  - **Nobody decides their own submission.** Checked in code, and by a trigger that refuses `decided_by = submitted_by`.
  - Reject needs a note. Edit-and-approve stores the edited payload and keeps the original in history.
  - A decided item can't be decided again.
- Functions other modules call: `submitForApproval(q, actor, …)`, `isApproved(q, tenantId, approvalId)`.
  Every decision publishes `marketing.approval_decided { approvalId, kind, sourceRef, decision ("approved" | "rejected" |
  "edited_approved"), experimentId, note, editedPayload }`.
- Hand-off agreed with the "Connect research to sales and learning" thread (2026-12-04): an approved `buyer_profile` calls
  `research.sendBuyerProfileIn(q, actor, experimentId)` in the same transaction, which publishes `research.buyer_profile.approved`.
  Draft buyer lists and playbooks are listed in Approvals via `sales.pendingResearchLists` and approved with
  `sales.approveResearchList` (publishes `prospect_list.approved`). Playbooks reads `sales.approvedPlaybooks`.
  Ad copy drafts live in `products/launch/ads`. Ads publishes `ad.draft_created { draftId, experimentId, optionLabel, submittedBy }`;
  marketing consumes it and creates the `ad_copy` approval (copy read via `ads.draftForApproval(q, draftId)`), and ads consumes
  `marketing.approval_decided`.

### 3.3 Department budget

- `marketing.budgets`: tenant_id, monthly_credits (set by owner), updated_by. `marketing.budget_spend`: research credits charged
  per month, written when research charges a run.
- `budgetStatus(q, actor)` returns limit, spent, left this month. Members see it in the workspace header.
- `checkRunBudget(q, actor, credits)` returns `ok` or `needs_approval`. A run that would go over creates an `over_budget_run`
  approval instead of starting; once a lead approves, research may start it. A lead's own over-budget run needs another lead or the owner.
- No budget set means no cap (the business wallet is still the hard limit). Owner can set 0 to pause research spend.

### 3.4 Notifications

`marketing.notifications` (recipient user_id, kind, approval_id, read_at). Members get "approved", "rejected (with note)",
"edited and approved". Leads get "new item to review". Leads' inbox is the Approvals screen (pending count in the nav).
RLS: you read only your own notifications.

### 3.5 Summarised sales insight only

- Sales module exports `outcomeSummary(q, tenantId, { from, to, experimentId? })`: counts and percentages per outcome tag. No lead
  names, no rep names, no notes, no call/email/text bodies, no recordings.
- Small groups are hidden: a breakdown with fewer than 5 outcomes shows "Not enough outcomes yet" so a single deal can't be identified.
- **Database guard:** new `app.is_marketing()` and RESTRICTIVE policies so marketing roles can't read `sales.*`, `integrations.calls`,
  recordings, outreach messages or texts at all. The summary runs as a `security definer` function that returns only aggregates.

### 3.6 Workspace navigation

`app/marketing/*`, existing app shell and components, no new styles. Nav (only what the role allows):
Research, Experiments, Personas, Campaigns, Approvals, Learning, Playbooks.
I build the shell, nav config (one exported file other threads add to), **Approvals**, **Playbooks** and the budget strip, and the
Team screen changes. Research, Experiments, Personas, Campaigns and Learning are being built by other threads; until they land, each
shows the existing empty state. Every screen has all five states, keyboard access, AA contrast, phone width.

Home routing: marketing roles land on `/marketing`; owners keep `/app` with a link to Marketing.

### 3.7 Migrate CMO users

Migration `0034_marketing.sql`: `update identity.users set role='marketing_lead' where role='cmo'`, same for open invitations,
then replace the check constraints so `cmo` can no longer be stored. One audit row per migrated user. Code drops `cmo` entirely.
Migration number is 0034 because PR #31 takes 0033.

### 3.8 Research module (PR #31)

PR #31 is unmerged. Its `research.workspace` key keeps working because I keep that key and give it to the new roles. When PR #31
merges first I rebase onto it, change its tests' `cmo` fixtures, and wire `checkRunBudget` into its create-run step.
If mine merges first, I'll tell that thread what to change.

### 3.9 Tests first

Written before code, run against real Postgres as `proveandlaunch_app`:
- Permission matrix: every role × every permission above, including cross-business targets.
- Role assignment: owner makes several leads; owner can't change own role; lead and member can't assign roles; super admin assigns owners.
- Approvals: member submits; member can't approve anything (403); **member can't approve own work**; lead can't approve own work
  (decided: another lead or the owner); reject without note refused; edit-and-approve keeps original; can't decide twice; other business can't see or decide;
  every decision writes audit + history in the same transaction; DB trigger blocks self-decision even if code is bypassed.
- Budget: owner sets, member can't set; member sees remaining; over-budget run becomes an approval; approved run proceeds.
- Notifications: member told on approve and reject; lead gets inbox item; nobody reads someone else's notifications.
- Sales insight: marketing gets percentages only; small groups hidden; marketing roles get zero rows from sales and call tables via RLS.
- Migration: a `cmo` user becomes `marketing_lead`; `cmo` can no longer be written.
- Existing tests that use `cmo` switch to `marketing_lead` / `marketing_member`. e2e roles story gets a marketing step.

Then the standing audit (security, engineering, UX checklists), all unit tests and e2e, and one PR.

## Open questions

A. Decided (Ajibola, 2026-12-04): a lead's own work is approved by another lead or the owner. Nobody approves their own work.
B. Should the new marketing screens be drawn on the design canvas first (as was done for prospect search)? Default: build them from the
   existing components without new styling, and show screenshots in the PR.
