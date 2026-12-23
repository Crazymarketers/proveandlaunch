# Run (agents) gap map

Date: 2026-12-07. Stage 0 of `docs/agents-product-design.md`. This document changes no code.

It compares the code on `main` (commit 5d5e49f, after PR 66) with the section "How it fits what's built" in `docs/agents-product-design.md`. For each screen and module it lists four things:

- **Exists:** what is in the code today, with its path.
- **Extend:** what has to change in that existing screen or module.
- **New:** what does not exist and has to be built.
- **Depends on:** what must be in place first.

Sources read: `CLAUDE.md`, `docs/master-build-agent.md`, `docs/integration-rulebook.md`, `docs/agentic-workforce-blueprint.md` (v1.1) and `docs/agents-product-design.md`. Both of the last two were added to `docs/` in this change, as the design doc asks.

---

## 1. Headline findings

1. **There is already a product switch, but it is cosmetic.** Each tenant row has `products jsonb` set to `{"ideas": bool, "sales": bool}` (migration 0008). The super admin turns these on in Create a business (`app/console/businesses/new/NewBusiness.tsx`, step 3) and in `platform/admin/commands.ts`, and a database trigger stops a business changing them itself (0031). However, no route, nav item or API checks this flag. A business with only Sales can still open `/marketing/*`. Stage 1 has to add server-side entitlement checks everywhere, not just a third switch.
2. **Autonomy exists in a smaller form.** Sales Autopilot (`platform/ai/autopilot.ts`, `/sales/autopilot`) has four levels (`off / suggest / approve / auto`), an owner ceiling, per-person levels, limits and rules. The design asks for five levels (0 Observe to 4 Coordinate), per agent and per action, with earned autonomy. On 2026-12-06 you decided **auto-send is off for every business** (a person approves every email and text). Run's "Act within limits" (for example, reminders sent at level 3) is a deliberate change to that decision, so it needs your OK (see section 9).
3. **Approvals live in three separate places.** These are marketing approvals (`/marketing/approvals`, `products/launch/marketing`), the Autopilot queue (`ai.autopilot`), and the owner's Human review queues (`/app/sales/setup/review`, `products/launch/sales/setup-detail.ts`). The design wants one Approvals and Human Review Center that agents also use. That means a shared approvals inbox fed by events, not a fourth queue.
4. **Outcomes measures sales only.** `/app/sales/setup/outcomes` has Results, an Outcome ledger, Contract & pricing and ROI tabs. It counts meetings held, deals won and interested buyers. There is no baseline, no target terms the client accepts, no evidence link per result, no bonus line on an invoice and no dispute. It is a good screen to extend into the shared Results page, but the engine behind it is new.
5. **Nothing runs agents yet.** PR 66 added 24 assistant tools as a panel on Console → Integrations. Among them are LangGraph, AgentScope, Retell, Nylas, Presidio, Mem0, Chatwoot, Pipecat, LiveKit and pgvector. Each one is a registry row with a licence, version and key check (`platform/integrations/assistant-tools.ts`, `services/assistant/docker-compose.yml`). No code calls them for real work. The `agents` module, the orchestrator, the skills registry, the policy engine, tenant memory and the evidence log are all new.
6. **The connections Run needs most already exist for sales.** These are RingCentral and Telnyx calling, Telnyx texting with STOP and 10DLC status, the Google and Microsoft calendars, company mail (Google Workspace and Microsoft 365), personal mailboxes and the Stripe Connect payments. All of them sit behind the port and adapter rules. They are built for a salesperson calling out. Run needs **inbound** work: answering calls with an AI voice, receiving texts, reading a shared inbox and a website chat. The industry systems (NexHealth, Propexo, Housecall Pro, Clio, Shopify, QuickBooks or Xero, Stedi) are all new.
7. **There is no role for company staff or for a Baaraku specialist.** The roles are `super_admin`, `owner`, `marketing_lead`, `marketing_member` and `sales` (`platform/identity/permissions.ts`). The office manager in the story (Bisi) and the specialist (Tobi) both need new roles. The closest foundation for the specialist is **Support access** (`/console/oversight/access` and the `support_access.*` events): staff ask for access to a business, the owner approves, and the access is logged.
8. **Healthcare hosting is a blocker for the dental pilot, not just a legal note.** The live database is on the Supabase free plan, and hosting is on Cloudflare Workers Paid. Patient data needs a BAA with every vendor that holds it. Supabase signs BAAs only on paid plans with a HIPAA add-on (verify). Cloudflare's BAA needs an enterprise plan (verify). This must be settled before Stage 6 goes live. It doesn't block building against a sandbox practice.

---

## 2. Product rename: Prove and Launch

| Where | Today | Change |
| --- | --- | --- |
| App title, metadata, auth frames, shells | "ProveAndLaunch" (43 places in `app/`, plus `components/`) and the wordmark PROVEANDLAUNCH® | "Prove and Launch". The products are named Prove (research), Launch (sales) and Run (agents). The wordmark's exact form is your call (see section 9). |
| Product switches | "Research" and "Sales" in Create a business and Products & partners | Prove, Launch, Run |
| Sales shell, owner dashboard copy | "Four things and you're selling." and similar | Reword per product only where a page talks about the whole platform |
| User-facing "MiroFish" | **None found.** `products/prove/learning/labels.ts` already hides the engine name from businesses. | Nothing to change |
| "MiroFish engine" | The engine's name in `products/prove/research/engine-registry.ts`, `adapters/mirofish.ts`, `engines/mirofish`, `ENGINE-REGISTRY.json` and the console research screen (super admin only) | **Flag, don't rename.** It is the upstream AGPL project's own name (github.com/666ghj/MiroFish). Renaming it would misattribute the licence. Rule 4 already keeps it away from businesses. |
| Docs | "MiroFish" in older specs, the rulebook title and `LICENSE.md` | Optional tidy-up in a docs-only change. Historical specs can stay as written. |
| Code identifiers | `proveandlaunch` (DB roles, Worker, Hyperdrive, repo) | **Keep.** Renaming infrastructure would cost a migration and redeploy for no user benefit. |

This rename is a code change, so it waits for your approval like everything else. It is small enough to go with Stage 1.

---

## 3. Super admin console

| Screen | Exists | Extend | New | Depends on |
| --- | --- | --- | --- | --- |
| Businesses → Create a business | `/console/businesses/new`: a five-step wizard (Business, Owner, Plan and products, Wallet and routing, Check and create). It has Research and Sales switches and needs at least one product. | Add a **Run** switch and rename the switches to Prove, Launch and Run. If Run is on, add steps to pick industry pack(s), assign a specialist, and set branding (logo, colours, app name, custom domain). | The pack picker, specialist picker and domain field | Entitlements (Stage 1), Marketplace manager (Stage 4), Specialists role (Stage 4), custom-domain support (section 7) |
| Businesses list and detail | `/console/businesses`, `[id]`: plan, status, products, suspend, delete | Show the products bought, the packs hired, the assigned specialist and Run health per business | — | Same as above |
| Products & partners | `/console/products`: which businesses use each product, plus partners and their health and cost. Partner names show here because this is the console. | Becomes the **Agent marketplace manager**: packs, versions, skills, required connections, default autonomy, prices, and Draft → Test → Publish → Retire | Pack and skill editor, versioning, publish flow | Skills registry and pack schema (Stage 2), Results definitions (Stage 5) |
| Plans & pricing | `/console/plans`, `/plans/credits`, `/plans/providers`: plans with a monthly fee, seats and credits; a price book of operation prices; provider costs | Add Run pricing: a base fee per pack, bonus rules per result and a monthly cap | Pricing model for bonuses (not credit-based) | Results engine (Stage 5); open decision on fees and caps |
| Integrations, Keys, Provider routing | `/console/integrations` (+ `[key]`, `calling`, `keys`), `/console/routing`. Includes PR 66's "Personal assistant tools" panel (24 tools; nothing calls them yet). | Add the agent connectors (NexHealth, Propexo, Housecall Pro, Clio, Shopify, QuickBooks or Xero, Stedi) and voice engines (Retell first), each behind the same adapter, vault and live key check. Move the assistant tools Run uses from "listed" to "wired". | One adapter per connector, plus a voice-engine port | Integrations port contract (exists); the Rulebook go-live checklist per provider; BAAs for health data |
| System health | `/console/health`, `[id]`: provider figures, queues, failed jobs, incidents | Add agent health: runs, failures, hand-offs, connection health from the Integration Doctor | — | Agents module (Stage 2), Integration Doctor (Stage 3) |
| Revenue & margin | `/console/revenue`: revenue, kept, margin per business | Add cost per result, results delivered, and margin per pack | — | Results engine (Stage 5), cost tracking per agent run |
| Oversight / Support access | `/console/oversight`, `/oversight/access`: staff ask for access to a business, the owner approves, and access is logged | Becomes the base for specialist assignment: assigned access instead of ask-each-time, still logged | — | Specialist role (Stage 4) |
| **New: Specialists** | — | — | Baaraku staff list, assignment to clients, workload, response times | New platform role `specialist` with assignment-scoped access (see section 6) |
| **New: Specialist console** (design's "New role") | — | — | Exceptions queue across assigned clients (ranked by risk and waiting time), client view, per-client rule fixes, weekly scorecard writer | Specialist role, evidence log, approvals inbox, Results engine |

---

## 4. Client owner and co-admins (the branded app)

| Screen | Exists | Extend | New | Depends on |
| --- | --- | --- | --- | --- |
| Sign up, Company setup | `/sign-up`, `/sign-up/business` ("Three short steps": Business, Team size, First invite). The super admin can also create a business. | First question: "What are you here for?" with Research, Sales and Agents (more than one allowed). Agents then asks for industry and then result. | Industry and result pickers | Entitlements, published packs |
| Company HQ | `/app` owner dashboard: a checklist (invite, logo, plan), to-dos, credits and a learning card | Show only the products bought. A Run-only client gets Today, Results, Agents, Approvals and Specialist. | "Today" card for agents | Entitlements, agents module |
| Outcomes ("Results as a Service") | `/app/sales/setup/outcomes`: result type (meetings, won, interested), target, period, plus Outcome ledger, Contract & pricing and ROI tabs (`products/launch/sales/setup-detail.ts`). Sales only. | Becomes the shared **Results** page for all three products: baseline, target, progress, evidence, bonus earned | Results engine behind it (definitions, baseline, attribution) | Results engine (Stage 5) |
| Autopilot control center | `/sales/autopilot`: approval queue, autonomy matrix (off / suggest / approve / auto), guardrails, live activity, capacity. Auto-send is off for everyone. | Becomes **Autonomy**: five levels per action per agent, limits (hours, money, discounts, channels), earned-autonomy suggestions to approve, automatic step-down. Money, legal, clinical and hiring actions are capped at Recommend. | Earned-autonomy engine | Agents module autonomy engine (Stage 2); your call on auto-send (section 9) |
| Approvals, Human Review Center | Three separate queues: `/marketing/approvals`, the Autopilot queue, and `/app/sales/setup/review` (review queues, automation policy, audit trail; 7 of 13 designed queues have no data source yet) | One inbox where agents' drafts and risky actions land beside research and sales approvals | A shared approvals inbox, fed by events from each module | Events contract for "approval requested / decided"; agents module |
| Admin → Integrations | `/app/settings` tabs: Profile, Branding, Security, Connections (the business's own email-sequence key), Payments (Stripe Connect), Phone, Your data | Plain-language connection steps per pack ("What phone system do you use?", "Where do you keep appointments?") | Per-pack onboarding connector flow | Agent connectors (Stage 3), pack required connections (Stage 4) |
| Compliance & opt-outs | `/app/sales/setup/compliance`: suppression list, AI detection, regional rules, data requests, log. `platform/privacy` handles opt-outs and 30-day deletion. `shared/compliance/calling-hours.ts` handles quiet hours. | Add AI disclosure lines (Texas healthcare), BAA status per vendor, Fair Housing and legal limits per pack | Per-pack compliance rules in the policy engine | Policy engine (Stage 2) |
| Wallet → Billing | `/app/billing`, `/billing/plan`, `/billing/credits`: Stripe subscription, credit packs, receipts (`platform/billing`). Payment grace and read-only after grace. | Base fee plus bonus, with evidence per line and a dispute button | Monthly results invoice, dispute flow, disputed lines held | Results engine, Stripe invoice items |
| Branding | `/app/settings` Branding tab: logo **text**, accent colour, recording retention (`business.settings`) | A logo **image**, colours, app name, custom domain and an optional "Powered by" line. The whole app renders in the client's brand. | Theming at request time; custom hostnames | Custom-domain hosting (section 7), open decision on domains |
| **New: Agent marketplace** | — | — | Browse packs by industry and result; "Hire this agent" starts onboarding | Published packs (Stage 4) |
| **New: Agent workspace** | Nearest things today: sales Conversations, Inbox, Meetings | — | Per agent: Today, Conversations (calls, texts, emails, chats), Tasks, Knowledge (SOPs, prices, FAQs), Connections, Activity log | Agents module, channels, tenant memory |
| **New: Baseline** | — | — | Two weeks of measurement at level 0, then the target to accept | Results engine, industry system read access |
| **New: Specialist** | — | — | Named specialist, message thread, weekly scorecards | Specialist role and console |

---

## 5. Company users, marketing and sales

| Screen | Exists | Extend | New | Depends on |
| --- | --- | --- | --- | --- |
| My work (company users) | **No such screen and no such role.** Business roles are owner, marketing_lead, marketing_member and sales. | — | A `staff` (company user) role and a "My work" page: agent hand-offs and approvals assigned to them, plus the agent's daily summary | Role design (owner assigns it, per rule 3); approvals inbox |
| Research, Use cases | Research workspace and experiments under `/marketing/*` (Research, Experiments, Personas, Campaigns, Ads, Approvals, Learning, Playbooks). "Use cases" is not a screen name in the code; Playbooks is the nearest match. | "Send to agent": the winning message becomes the agent's script, with prediction tracking | Script hand-off from a research result | Cross-product event `research.script_sent` (new), agents knowledge store |
| Sales Floor, Inbox, Pipeline | `/sales/floor`, `/sales/inbox`, `/sales/pipeline` and the rest of the sales shell | Agents can work the follow-up. Warm leads found by agents arrive tagged with the source conversation, with no patient records. | — | Run → Launch warm-lead event; sensitivity tags on agent data |

---

## 6. Modules

| Module | Exists | Extend | New | Depends on |
| --- | --- | --- | --- | --- |
| `identity` | Roles, `assertCan()`, invitations, staff logins, TOTP | Add business role `staff` and platform role `specialist`. A specialist's access is limited to assigned tenants and every access is logged. Owners assign `staff`; only the super admin assigns specialists. | Assignment table and the RLS policy for specialist access | Rule 1 (RLS) and rule 3 (nobody changes their own role) |
| `business` | Signup, settings (logo text, accent), overview | Entitlements, full branding and the "what are you here for" signup | — | — |
| `admin` | Console reads and commands, price book, support access | Pack publishing, specialist assignment, Run pricing, agent dashboards | — | agents, results |
| `billing` / `payments` | Stripe subscriptions, credits, receipts. Stripe Connect is used for businesses invoicing their own customers. | Results invoice (base fee plus evidenced bonus lines), disputes, hold on disputed lines | — | results |
| `integrations` | Ports (calendar, calling, mailbox, outreach, data), adapters (RingCentral, Telnyx, Google and Microsoft calendar and mail, IMAP/SMTP, Saleshandy, data providers), vault, key checks, jobs with retries, the assistant-tools registry | Inbound calling and texting, a voice-engine port, a unified email adapter (Nylas), a chat-widget channel, industry-system ports, a browser-worker port | **Integration Doctor** (health, retry, switch, fall back, alert) | Rulebook checklist per provider |
| `ai` | Model access, prompt-injection guard, context builder, Autopilot, hot-lead flags | Reuse the guard and model gateway for agents. Autopilot's levels move to the shared autonomy engine. | — | agents |
| `sales` | Leads, pipeline, inbox, meetings, sequences, outcomes ledger | Receive warm leads from Run. Hand new customers to Run. | — | events |
| `research` / `learning` / `marketing` | Experiments, outcomes, calibration, approvals, playbooks | "Send to agent", calibration from real agent conversations (summaries only) | — | events |
| `privacy` | Opt-outs, deletion requests | Agent data in deletion and export ("your data stays yours") | — | agents, memory |
| **New: `agents`** | — | — | Department-head orchestrator per hired agent, skills registry (versioned), autonomy engine (0–4, earned, step-down), policy check before every tool call, Presidio masking, tenant memory (Postgres + pgvector, tagged records), evidence log, hand-off to approvals or the specialist | queue, policy, memory, integrations |
| **New: `results`** (or Results inside `billing`) | Sales outcomes ledger only | — | Result definitions per pack, baseline mode, targets and terms, attribution to evidence, monthly bonus, cap, pause and re-baseline | agents evidence log, billing |
| `shared/events` | Outbox, consumers, about 130 event types (sales, research, ads, billing, integrations, support access, and so on) | — | `agent.*`, `approval.*`, `result.*`, `specialist.*` and the cross-product events in section 8 | — |
| `shared/db` | `withTenant()` / `withPlatform()`, RLS on every tenant table, migrations up to **0065** on main; PR 67 (speed and security sweep) takes 0066 and 0067, so the next free number is 0068 | — | The pgvector extension (none yet), plus new schemas for agents and results, all with RLS forced | Supabase plan choice (BAA) |
| Job queue | `integrations.jobs` with retries, `platform.failed_jobs` and `platform.queues`, run by a 5-minute Cloudflare cron through `/api/jobs/run`. Research has its own queue. | A 5-minute cron is too slow to answer a call or a text. Agents need durable, near-real-time runs. | A durable runner for agent graphs (LangGraph needs a Python or long-lived host; Workers can't host it) | Hosting decision (section 7) |
| `services/assistant` | A Docker compose file for Presidio, Docling, Activepieces, Chatwoot, LiveKit and Kokoro on localhost. Presidio, Chatwoot and LiveKit ran in the cloud test. | A production host for the services Run uses | Our own wrappers for LangGraph, Mem0 and others | Hosting decision |

---

## 7. Infrastructure the design assumes but the platform doesn't have yet

1. **A long-lived agent runtime.** The app runs on Cloudflare Workers (request-scoped, no long processes). LangGraph, Presidio, voice streaming and browser workers need a container host. The research engines already have this problem: they run as separate services. Run needs the same pattern and a production host, which is also listed as owed in PR 66.
2. **Real-time voice.** Answering a call needs a streaming voice engine. The design says to start with a managed engine (Retell); Retell's key check already exists in PR 66. Then the phone system forwards or SIP-routes calls to it.
3. **Custom domains per client.** On Cloudflare this means Cloudflare for SaaS custom hostnames, plus per-host branding at request time. An open decision chooses between this and a shared address with the client's logo.
4. **BAA-covered data path for health data.** Database, hosting, model provider, voice engine and logs (Sentry, Langfuse) all need a BAA or must be kept free of health data. Presidio masking reduces what reaches models, but it does not remove the need for BAAs where the records are stored.
5. **pgvector.** It isn't enabled in any migration yet.

---

## 8. Cross-product events

| Flow | Existing events to build on | New |
| --- | --- | --- |
| Prove → Run (scripts) | `research.experiment_completed`, `research.ad_copy_approved`, `research.prediction_recorded` | `research.script_sent_to_agent`, consumed by agents' knowledge store |
| Prove → Launch (buyer profile) | `research.buyer_profile.approved`, `prospect_list.drafted` (already built, PR 32) | — |
| Run → Launch (warm leads) | `lead.created`, `sales.lead_signal` | `agent.warm_lead_found` with a conversation summary and no sensitive records |
| Run → Prove (calibration) | `learning.grounding_updated`, `learning.manual_signal_recorded` | `agent.objection_heard` / `agent.outcome_recorded` (summaries only) |
| Launch → Run (onboarding) | `deal.won` | Consumer in agents that starts onboarding when the business has Run |
| Launch → Prove (outcomes) | `outcome.tagged`, `deal.won`, `deal.lost` (already feed learning) | — |

Every consumer checks the receiving product's entitlement before acting.

---

## 9. Decisions still open

These are from the design doc:

- [ ] Name of the agents product ("Run" is a working name)
- [ ] Branded app: custom domain per client from day one, or a shared address with the client's logo first
- [ ] "Powered by Prove and Launch" on branded apps: show or hide
- [ ] Specialist ratio (the story assumes 25–40 clients each), hours and response-time promises
- [ ] Base fee and bonus per pack, plus the monthly bonus cap
- [ ] Voice engine for the dental pilot (the blueprint recommends Retell)
- [ ] Three pilot practices and their named specialists
- [ ] Countries: US only at launch, or Nigeria too
- [ ] Legal review: HIPAA and BAAs, TCPA and AI-voice consent, Texas AI disclosure, results-based billing terms

These came up during the gap review:

- [ ] **Auto-send.** You decided on 2026-12-06 that a person approves every email and text. Run's level 3 sends reminders and confirmations without a person approving each one. Does auto-send stay off for Launch and open for Run actions that have earned level 3? Or does Run also start with every send at Draft?
- [ ] **Hosting for health data.** Move the database to a Supabase plan with a BAA (or another BAA-covered Postgres), and decide what hosts the agent runtime and voice. Needed before any real patient data, not before building against a sandbox.
- [ ] **Wordmark.** Should "Prove and Launch" replace PROVEANDLAUNCH® in the wordmark and page titles, and in what exact form?
- [ ] **Company user role name.** Is it "Staff", "Team member" or "Office staff"? Do they log in to the branded app only?
- [ ] **One approvals inbox.** Should it replace the three queues on screen, or sit beside them at first?
- [ ] **Agent runtime.** The design names LangGraph. The blueprint also suggests a short AgentScope trial in Phase 0. Should we trial it, or go straight to LangGraph?

---

## 10. Suggested order and what each stage needs first

| Stage (from the design doc) | Can start when | Biggest dependency |
| --- | --- | --- |
| 1. Entitlements and branded app (+ rename) | Now, after approval | Custom-domain decision (Stage 1 can ship with the shared address first) |
| 2. Agent core | After Stage 1 | Agent runtime host; auto-send decision; pgvector migration |
| 3. Channels | After Stage 2's ports | Voice engine choice; Rulebook checklists; NexHealth sandbox access |
| 4. Marketplace, specialists, dashboards | Can run alongside Stage 3 | Specialist role and assignment RLS |
| 5. Results engine and billing | After Stage 2 (needs the evidence log) | Fee and bonus decisions |
| 6. Dental pack, Bright Smile journey | After Stages 3–5 | BAA-covered hosting for anything beyond a sandbox |
| 7. Cross-product events | After Stage 2; independent of 3–6 | Entitlement checks in every consumer |
| 8. Pre-pilot review | Last | Everything above |

Migration numbers start at 0068, because PR 67 (the speed and security sweep) takes 0066 and 0067. Each stage should check for the next free number when it is built.
