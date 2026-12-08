# Prove and Launch Agents: Product Design and Build Prompts

2026-12-06 · Ajibola

Add industry agents to Prove and Launch as a third product, built on the same accounts, roles, integrations, approvals and results engine, and sold on its own or with research and sales.

## The story: Prove it. Launch it. Run it.

Every business owner has the same three worries: *Will this work? Who will buy it? Who's going to do all the work?* Prove and Launch answers all three, one product for each, and a business can buy one, two or all three.

| Product | The owner's worry | What it does | Proof it worked |
|---|---|---|---|
| **Prove** (Research) | "Will this work?" | Tests ideas, ads, reactions and markets on simulated audiences before money is spent | Prediction vs real result |
| **Launch** (Sales) | "Who will buy it?" | Finds real buyers, runs outreach, calls, meetings and pipeline | Meetings, deals, revenue |
| **Run** (Agents) | "Who's going to do the work?" | Industry agents answer the phone, book, follow up, chase and report, with a named Baaraku specialist behind them | The business result agreed up front (filled chairs, booked jobs, collected revenue) |

**The promise to the client:** *We don't sell you software or hours. We take on a result, and you only pay the bonus when we deliver it.*

Three design rules hold the story together:

1. **One account, one login, one wallet.** Whatever a business buys, it has one company, one team, one bill and one results page. Adding a product later is a switch, not a migration.
2. **Show results, not tools.** Clients see outcomes, approvals and a scorecard. They never see the 30 integrations underneath.
3. **Every product makes the others smarter.** Research tells agents what to say, agents and sales show what really happened, and that sharpens the next test.

## Where an agent lives

An agent has no single home. It works wherever the business's customers and systems already are, and reports back to one place: the branded app. The blueprint's rule applies: use the client's own phone, inbox and software first, and only provide a number or tool when they have none.

| Channel | What the agent does there | How it connects |
|---|---|---|
| **Phone** | Answers calls, after-hours and overflow; calls back missed callers and confirms appointments (outbound only with consent) | Client's own system first: RingCentral (preferred), Teams Phone, Zoom Phone or other PBX via call forwarding or SIP. No phone system: a Telnyx number from Prove and Launch. Voice engine is a separate, swappable layer (managed engine for pilots, open-source later) |
| **Text and WhatsApp** | Reminders, confirmations, missed-call text-back, rebooking, review requests | Client's number via RingCentral or Telnyx; WhatsApp Business. 10DLC registration and STOP handling per client |
| **Email** | Reads and sorts the shared inbox, drafts replies, follows up, sends reports | Client's Gmail or Microsoft 365 by OAuth (via a unified email API such as Nylas) |
| **Website chat** | Answers questions, captures leads, books | A Prove and Launch chat widget the client pastes onto their site, or their existing chat tool |
| **Client's business systems** | Books, updates records, checks insurance, logs jobs, sends invoices | Official APIs first, then unified connectors: NexHealth (dental and medical), Propexo (property), Housecall Pro or Jobber (home services), Clio (legal), Shopify (e-commerce), QuickBooks or Xero (accounting), Stedi (insurance checks) |
| **Calendar** | Finds slots, books, reschedules | Google or Microsoft calendar by OAuth, or the practice system's own scheduler |
| **Browser (fallback)** | Uses portals that have no API, such as an insurer website | Isolated, allow-listed browser worker; every step recorded; only for portals the client authorises |
| **The branded app** | Where the client sees results, approves actions, chats with the agent and reaches their specialist | Web app plus mobile; the client's logo and colours |
| **Team chat** | Daily brief, alerts, approvals on the go | Slack or Teams (optional) |

The client never sees this table. Onboarding asks plain questions, like "What phone system do you use?" and "Where do you keep appointments?", and connects the smallest set needed to deliver the chosen result.

## Anatomy of an agent

Every agent in the marketplace is built from the same six parts. That's what lets you launch 15 industries without building 15 products.

| Part | What it is | Dental example |
|---|---|---|
| **Department head** | The agent's lead: turns the result into daily tasks, assigns skills, tracks progress, escalates | "Dental Operations Director" |
| **Result** | One measurable outcome the client buys, with a baseline | Cut no-shows from 14% to under 8%; recover cancelled appointments |
| **Skills** | Reusable abilities shared across industries | Front-desk voice, scheduling and waitlist, recall, insurance check, review requests |
| **Connections** | The client systems it needs, and only those | RingCentral line, NexHealth (to the practice system), Outlook, payments |
| **Autonomy level** | How much it may do alone, per action: 0 Observe, 1 Recommend, 2 Draft, 3 Act within limits, 4 Coordinate | Reminders at level 3; refund requests at level 1 |
| **Human specialist** | A named Baaraku person who handles exceptions, approves risky actions and talks to the client | "Your specialist: Tobi" |

**Autonomy is earned, not given.** A new client starts most actions at Draft (the client or specialist approves). An action moves up a level only after a run of approvals with almost no edits and no complaints, and drops back after any complaint or error. Money movement, legal advice, clinical judgment and hiring decisions never go above Recommend.

**Industry packs** are pre-built combinations of these parts. The super admin publishes them in the marketplace in the blueprint's order: Dental, Home Services, Property Management, E-commerce, Legal, Medical, then the rest. A "General business" pack (receptionist, sales follow-up, customer service, executive assistant) lets any company start.

## One story through every role

*Bright Smile Dental in Plano loses about 30 appointments a month to no-shows and late cancellations. The front desk is two people, and the phone rings out at lunch.*

**1. You, the super admin.** You've published the Dental pack in the marketplace: its result ("Fill your chairs"), skills, required connections, starting autonomy levels, base fee and bonus terms. When Bright Smile signs up, you see it appear in Businesses with one product switched on: Run. You assign a specialist, Tobi, from your staff list. Across all clients you watch agent health, cost per result, margin and accuracy, and you're paged only when something fails.

**2. The owner, Dr. Ade.** She lands on the Bright Smile app, in her colours, not on a Prove and Launch homepage. Onboarding asks one question at a time: *What do you want to fix?* She picks "Reduce no-shows and recover cancellations". *What phone system do you use?* RingCentral, connected in one click. *Where are your appointments?* Dentrix, connected through NexHealth. She sets limits (no texts after 8pm, never offer discounts) and invites her office manager. The agent then watches for two weeks without acting, to measure her baseline. On day 15 she sees: *"Your baseline: 14.2% no-shows, 31 lost appointments a month. Target: under 8%. Ready to start?"*

**3. The office manager, Bisi (company user).** Her day starts in **Today**: 6 appointments recovered overnight, 2 actions waiting for her approval (a patient asking for a payment plan, a reschedule outside policy), and a note from Tobi. She approves one, declines the other with a reason, and the agent learns from both. She never configures anything.

**4. The patient, Mr. Okafor.** He cancels by text at 7am. Within a minute he gets a reply offering two new slots; he picks one. The 10am gap goes to the waitlist, and another patient takes it by 7:20. Neither knows which steps were AI and which were people, though every call starts with a disclosure that an AI assistant is helping (required for Texas healthcare).

**5. The specialist, Tobi (Baaraku staff).** Tobi looks after 25 to 40 practices from one console. He sees only the exceptions: an angry patient, an insurance portal that failed, an action the agent wasn't sure about. Every week he sends Dr. Ade a short scorecard and a call note. When something keeps going wrong, he fixes the rule, and the fix applies to that practice only.

**6. Marketing and research (if Bright Smile adds Prove).** Before launching teeth whitening, the marketing lead tests three offers on simulated patients. The winning message goes straight into the agent's recall script, and real bookings show whether the prediction held.

**7. Sales (if Bright Smile adds Launch, or for multi-location groups).** A Run agent finds a corporate client interested in employee dental plans and hands it to Launch as a warm lead with the conversation attached. Sales sees the lead on its timeline; it never sees patient records.

**8. Month end.** The Results page shows: no-shows 14.2% → 7.6%, 27 appointments recovered, about $8,100 revenue recovered, based on the practice's average appointment value. The invoice shows the base fee plus the agreed bonus, with every recovered appointment listed as evidence. Dr. Ade can question any line with one tap.

The numbers in this story are illustrative. Real targets come from each client's baseline.

## How it fits what's built

Most of what agents need already exists in the current design (the MiroFish Enterprise canvas): Outcomes is already labelled "Results as a Service", and the Autopilot control center, Human Review Center, Approvals, Wallet, and Products & partners are all there. Agents extend those screens; only a few screens are new.

**Super admin**

| Screen | Change |
|---|---|
| Businesses → Create a business | Add product switches: Prove, Launch, Run. If Run: pick industry pack(s), assign a specialist, set branding (logo, colours, app name, custom domain) |
| Products & partners | Becomes the **Agent marketplace manager**: publish and version industry packs, skills, required connections, default autonomy, prices |
| Plans & pricing | Add Run pricing: base fee per pack plus bonus rules per result |
| Integrations, Keys, Provider routing | Add agent connectors (NexHealth, Propexo, Housecall Pro, Clio, Shopify, QuickBooks, Stedi, Nylas) and voice engines, all behind the same adapter rules |
| System health, Revenue & margin | Add agent health, cost per result, results delivered, margin per pack |
| **New: Specialists** | Baaraku staff list, assignment to clients, workload, response times |

**Client owner and co-admins (branded app)**

| Screen | Change |
|---|---|
| Sign up, Company setup | First question: "What are you here for?" Research, Sales, Agents (more than one allowed). Agents: pick industry, then result |
| Company HQ | Shows only the products bought; a Run-only client sees Today, Results, Agents, Approvals, Specialist |
| Outcomes (Results as a Service) | Becomes the shared **Results** page: baseline, target, progress, evidence, bonus earned, for every product |
| Autopilot control center | Becomes **Autonomy**: each action's level, limits (hours, money, discounts), and "earned autonomy" suggestions to approve |
| Approvals, Human Review Center | Agents' drafts and risky actions land here alongside research and sales approvals |
| Admin → Integrations | Plain-language connection steps per pack ("What phone system do you use?") |
| Compliance & opt-outs | Add AI disclosure lines, healthcare rules (BAA status), Fair Housing and legal limits per pack |
| Wallet → Billing | Base fee plus bonus with evidence per line; dispute button |
| **New: Agent marketplace** | Browse packs, see the result each one sells, "Hire this agent" |
| **New: Agent workspace** | Per agent: Today, Conversations (calls, texts, emails, chats), Tasks, Knowledge (SOPs, prices, FAQs), Connections, Activity log |
| **New: Baseline** | Two-week measurement progress, then the agreed target |
| **New: Specialist** | Your named specialist, message thread, weekly scorecards |

**Company users (staff)**

| Screen | Change |
|---|---|
| My work | Add agent hand-offs and approvals assigned to them; the agent's daily summary |

**Marketing and sales (only if bought)**

| Screen | Change |
|---|---|
| Research, Use cases | "Send to agent": the winning message becomes the agent's script, with prediction tracking |
| Sales Floor, Inbox, Pipeline | Agents can work the follow-up, and warm leads found by agents arrive tagged with the source conversation |

**New role: Baaraku specialist (staff console)** An exceptions queue across their assigned clients, ranked by risk and waiting time; a client view; rule fixes per client; a weekly scorecard writer. Specialists see only their assigned clients, and all access is logged.

## Results as a service

The whole business model rests on five steps. If any step is vague, clients will argue about the bonus.

1. **Pick one result.** Each pack offers 2–4 results written in the client's language, each with an exact definition. Example: "Recovered appointment: a cancelled or no-show slot rebooked within 14 days by the agent."
2. **Measure a baseline.** For two weeks the agent only observes (autonomy level 0) and records the starting numbers from the client's own systems. The client approves the baseline before work starts.
3. **Agree the target and the terms.** Base fee (covers running costs and the specialist) plus a bonus per result, or for beating the target. Shown in plain words and accepted in the app.
4. **Attribute every result.** Each counted result links to its evidence: the call, text or task that produced it, and the record it changed in the client's system. Results the agent didn't cause aren't counted.
5. **Bill with evidence, allow disputes.** The monthly invoice lists the base fee, each result with its evidence, and the bonus. The client can dispute a line; the specialist reviews it within an agreed time, and disputed lines aren't charged until resolved.

**Guardrails on the bonus:** cap the monthly bonus; pause the bonus if a client's own system data is missing or broken; re-baseline when the business changes a lot (new location, new hours); and never let the agent take risky actions to chase a bonus (the autonomy limits always win).

### The client promise

Every screen, rule and price serves this promise. Show it on the marketplace, in onboarding and on every invoice.

1. **You buy a result, not software.** We agree one outcome with you in plain words before any work starts.
2. **No result, no bonus.** The bonus is earned only for results we can prove we delivered.
3. **You see the proof.** Every counted result links to the call, text or task that produced it.
4. **Quick wins in week one.** After the baseline, the first actions are low-risk wins (missed-call text-back, reminders, review requests) so value shows up fast.
5. **A real person owns your account.** Your named specialist answers you and fixes problems.
6. **You stay in control.** The agent never does more than you allow, and you can lower its limits at any time.
7. **Your data stays yours.** It's never shared with another business, and you can export it whenever you want.
8. **Fair billing.** Dispute any line with one tap; disputed lines aren't charged until resolved.

Build check: Stage 8 adds a "client promise" test. For each of the eight points, show where the product keeps it, and flag anything that breaks it.

## How the three products feed each other

Each product works alone. Together they form one loop, and the loop is the reason to buy more than one.

| From | To | What passes | Example |
|---|---|---|---|
| Prove | Run | Winning messages, offers and objections become the agent's scripts | The tested whitening offer goes into recall texts |
| Prove | Launch | Buyer profile becomes a prospect list | "Dental groups with 3–10 locations in Texas" |
| Run | Launch | Warm business leads found in agent conversations | A caller asks about corporate plans |
| Run | Prove | Real customer words, objections and outcomes calibrate the personas | Patients' real reasons for cancelling |
| Launch | Run | New customers handed to an agent for onboarding and follow-up | A signed clinic gets its welcome and setup calls |
| Launch | Prove | Sales outcomes check the predictions | Did the predicted best segment actually buy? |

The rules stay the same as in the rest of the platform: modules talk only through events, data never crosses between client companies, sales never sees patient or other sensitive records, and marketing sees summaries, not individual conversations.

## Build prompts, stage by stage

Paste these into Claude Code in the proveandlaunch project, one stage at a time. Before Stage 0, save the blueprint as `docs/agentic-workforce-blueprint.md` and this doc as `docs/agents-product-design.md` in the repo. Each stage ends with tests and your approval.

**Stage 0: Audit what exists**

```
Read CLAUDE.md, docs/master-build-agent.md, docs/integration-rulebook.md, docs/agentic-workforce-blueprint.md and docs/agents-product-design.md. Use superpowers:brainstorming.
The product is now called Prove and Launch, with three products: Prove (research), Launch (sales), Run (agents). Rename MiroFish in user-facing text.
Compare the current code and screens with docs/agents-product-design.md, section "How it fits what's built". Produce docs/agents-gap-map.md: for each screen and module, what exists, what to extend, what's new, and dependencies. Don't change code. Wait for my approval.
```

**Stage 1: Products, entitlements and the branded app**

```
Add product entitlements:
1. Each company has products switched on: prove, launch, run (any combination). Super admin sets them in Create a business; a company can request more from billing.
2. Navigation, routes and API endpoints check entitlements on the server; a Run-only company sees only Today, Results, Agents, Approvals, Specialist, Settings, Billing.
3. Sign-up asks "What are you here for?" (Research, Sales, Agents; multi-select). Agents asks for industry, then result.
4. White-label: per company logo, colours, app name and custom domain (e.g. app.brightsmile.com); the branded app hides Prove and Launch branding except a small "Powered by" line, if I choose to keep it.
5. Tests: entitlement checks on every route; a Run-only user gets 403 on research and sales endpoints.
```

**Stage 2: Agent core**

```
Build the agents module following the blueprint's architecture, behind our existing rules (loose coupling, events, tenant isolation):
1. Department head orchestrator per hired agent (LangGraph, durable jobs through our queue), turning the chosen result into tasks.
2. Skills registry: versioned, reusable skills (receptionist, scheduling, recall, inbox, reviews, follow-up, reporting) with inputs, outputs, required connections and risk level.
3. Autonomy engine: per company, per agent, per action level 0–4; limits (hours, money, discounts, channels); earned-autonomy suggestions after N clean approvals; automatic step-down on complaint or error; money, legal, clinical and hiring actions capped at Recommend.
4. Policy check before every tool call (consent, quiet hours, jurisdiction, data class, money limits); Presidio masking of personal and health data before any outside model; health and legal data only to providers with a signed BAA or self-hosted US models.
5. Tenant memory: Postgres plus pgvector, every record tagged with company, source, time, confidence, sensitivity and retention.
6. Evidence log: every action records recommendation, evidence, policy result, approver, tool call, result.
7. Human hand-off: anything below confidence or above risk goes to Approvals or the specialist queue; nothing is silently dropped.
Write tests first for autonomy limits, policy blocks and tenant isolation.
```

**Stage 3: Where agents live (connections)**

```
Add agent channels as adapters under the integrations module, following docs/integration-rulebook.md:
1. Phone: bring-your-own first (RingCentral preferred; call forwarding or SIP for others); Telnyx number when the client has none. Voice engine behind its own adapter (managed engine for the pilot, swappable later). AI disclosure line at the start of calls where required.
2. Text and WhatsApp: client number via RingCentral or Telnyx; STOP handling; 10DLC status shown per client.
3. Email: client Gmail or Microsoft 365 via one unified email adapter.
4. Website chat widget: a snippet the client pastes; conversations land in the agent workspace.
5. Industry systems through unified connectors where possible: NexHealth (dental first), then Housecall Pro, Propexo, Shopify, Clio, QuickBooks/Xero, Stedi.
6. Browser worker as fallback only: isolated, allow-listed portals, every step recorded, client authorisation required.
7. Integration Doctor: health checks on every connection; on failure retry, switch connector, fall back, then alert the specialist and the client.
```

**Stage 4: Marketplace, super admin and specialists**

```
1. Super admin Agent marketplace manager (extends Products & partners): create and version industry packs (department head, results with exact definitions, skills, required connections, default autonomy, base fee, bonus rules, compliance notes). Draft, test, publish, retire.
2. Client Agent marketplace: browse packs by industry and result; "Hire this agent" starts onboarding.
3. Specialists: new staff role; super admin assigns specialists to companies; specialist console with an exceptions queue ranked by risk and waiting time, client view, per-client rule fixes and weekly scorecard writer. Specialists see only assigned companies; all access logged.
4. Super admin dashboards: agent health, cost per result, results delivered, margin per pack, specialist workload.
```

**Stage 5: Results engine (results as a service)**

```
Extend Outcomes into the shared Results engine for all three products:
1. Result definitions per pack with exact counting rules.
2. Baseline mode: two weeks at autonomy level 0, reading the client's own systems; client approves the baseline.
3. Targets and terms accepted in the app (base fee, bonus per result or for beating target, monthly cap).
4. Attribution: each counted result links to the conversation or task that caused it and the record it changed; results the agent didn't cause aren't counted.
5. Billing: monthly invoice in Wallet with base fee, evidenced results and bonus via Stripe; dispute button; disputed lines held until the specialist resolves them.
6. Re-baseline and bonus-pause rules when data is missing or the business changes.
```

**Stage 6: Dental pilot pack, end to end**

```
Build and publish the Dental pack: result "Reduce no-shows and recover cancellations"; skills receptionist, scheduling and waitlist, recall, inbox, review requests; connections RingCentral, NexHealth, Outlook or Gmail, payments; Texas AI disclosure in every patient script; BAA required before go-live.
Run the full Bright Smile journey from docs/agents-product-design.md with a sandbox practice: signup, onboarding, baseline, approvals, specialist exceptions, results, invoice. Report each step pass or fail.
```

**Stage 7: Connect the three products**

```
Add the cross-product events from docs/agents-product-design.md ("How the three products feed each other"): Prove to Run scripts, Run to Launch warm leads, Run to Prove calibration, Launch to Run onboarding, Launch to Prove outcomes. Events only, entitlement-checked, no sensitive data crossing to sales, summaries only for marketing.
```

**Stage 8: Final review before pilots**

```
Act as the three-person team in docs/master-build-agent.md. Use audit-suite:full-audit (repo mode) and strategy-consultant:sense-check.
Write docs/agents-pre-pilot-review.md covering: entitlements and branded app; every channel working; autonomy limits and policy blocks; HIPAA, TCPA, 10DLC and Texas AI-disclosure handling; specialist console; results, attribution and billing; cross-product events; tenant isolation; cost per result vs base fee; and the eight-point client promise (show where each point is kept, flag any break). Walk through it as a super admin, owner, office manager, specialist, patient, marketing lead and sales rep, and list every point of confusion. Fix every fail, then re-run all tests.
```

## Decisions

**Decided (Dec 7):**

- [ ] **No separate product name.** Agents are part of Prove and Launch and live in the Agents space ("Run" in this doc means that space).
- [ ] **Each agent has a US first name per industry**, for example Lawrence for the dental front desk, always labelled as an AI agent.
- [ ] **Voice:** reuse the voice integration already in Prove and Launch.
- [ ] **Market:** US first.
- [ ] **Specialists:** one Baaraku specialist looks after a group of client businesses; start the pilot at about 10–15 clients each and adjust.

**Later:**

- [ ] **Base fee and bonus** per pack, decided after testing
- [ ] **Branded app:** custom domain per client, or a shared address with the client's logo first
- [ ] **"Powered by Prove and Launch"** on branded apps: show or hide
- [ ] **Three pilot practices** and their specialists

**Legal review: what to ask a US lawyer to cover before pilots**

1. **Healthcare data (HIPAA):** business associate agreements with each dental or medical client and with every vendor that touches patient data (voice, phone, AI models, hosting); our security policies and breach process.
2. **Calls and texts (TCPA, FCC AI-voice rule):** consent wording for AI calls and texts, Do Not Call, quiet hours, STOP handling, and 10DLC registration.
3. **Call recording:** consent in states that require everyone on the call to agree.
4. **AI disclosure:** Texas healthcare AI disclosure, plus any other state rules where clients operate, and the wording agents use to say they're AI.
5. **Hiring agents:** state and city rules on automated hiring tools (bias audits, candidate notices, such as New York City's), EEOC guidance, and background-check rules (FCRA).
6. **Housing and legal packs:** Fair Housing rules for property agents; no legal advice from legal agents.
7. **Results-based contract:** how results are defined and counted, the bonus, disputes, caps, limits of liability, and the simulation disclaimer for research.
8. **Client terms and privacy policy:** data ownership, retention, export, deletion, and use of anonymised data across clients.
9. **Data providers:** Apollo, Lusha and others' terms on storing and reusing their data.
10. **Open-source licenses:** the AGPL engine and the yellow and red items in the blueprint's license map.

*Follow docs/STANDARDS.md (built on the top-rated GitHub sources) and docs/DATA-PROTECTION.md alongside this doc. Where they are stricter, they win.*
