# Baaraku Final Agentic Workforce Blueprint v1.1

**AI does the work. Baaraku supervises the exceptions. The client measures the outcome.**

November 2, 2026. Master version. Structure from ChatGPT's consolidated blueprint; research, pain data, phone strategy, compliance specifics, model economics and license verification from Claude's Review, Skills Map and Edge Stack. Items marked **(verify)** were found by one research pass and not checked by the other; confirm before external use, procurement or code reuse. Pricing, star counts and funding figures are time-sensitive.

## 1. Executive decision

Baaraku will build one multi-tenant agentic workforce platform, not 15 separate AI assistants and not a thin wrapper around popular SaaS tools: reusable skills, a provider-neutral connection layer, industry operating packs, measurable KPIs, and a named Baaraku Human Specialist for exceptions and high-risk work.

- **Own:** orchestration, the outcome and KPI model, tenant memory, policy engine, cost router, provider benchmarking, human supervision, evaluation and rollback, industry workflow IP.

- **Rent or connect:** systems of record, premium data, telephony, EHR, practice, property, MLS and carrier access.

- **Self-host:** permissively licensed components where it creates a real cost, privacy or margin advantage.

- **AI for** reasoning, classifying, drafting and research; **deterministic code for** money, reconciliation, permissions and critical writes.

- **Measure** cost per successful business outcome, not the number of integrations.

- **Sell outcomes, not hours:** a two-week KPI baseline for every client; base fee plus a bonus tied to recovered appointments, booked jobs or collected revenue.

## 2. Where the notes agreed, and final resolutions

| Topic                   | Final decision                                                                                                                                                                        |
|-------------------------|---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| Product shape           | One platform, shared skills, industry packs; no separate codebase per industry.                                                                                                       |
| Human layer             | The named Human Specialist is a product feature and the moat (competitors sell software; Baaraku sells software plus 200+ trained people), not a temporary workaround.                |
| Build order             | Dental, Home Services, Property Management, E-commerce, Legal, then Medical (narrow start: eligibility, prior auth, referrals).                                                       |
| Orchestration           | LangGraph as default; short AgentScope (Apache 2.0) trial in Phase 0 because it ships multi-tenancy, approvals and voice.                                                             |
| Workflow automation     | Activepieces (MIT core). n8n removed: its license allows only internal use or free non-commercial sharing.                                                                            |
| Phones                  | Bring your own phone (RingCentral, Microsoft Teams Phone, Zoom Phone, existing PBX). Twilio optional, never the default, including in the Dental pack.                                |
| Voice engine            | Managed engine for pilots (Retell recommended for its self-serve BAA), portable abstraction from day one, move high-volume work to Pipecat, LiveKit or open speech models by Phase 3. |
| Browser worker          | browser-use and Stagehand (MIT) by default; Skyvern (AGPL) only isolated and unmodified after legal review.                                                                           |
| Open source             | Adopt the green list; isolate and review yellow; do not embed red without commercial terms (Section 9).                                                                               |
| Data                    | Signal and cost router: owned and free signals first, premium enrichment only after fit and intent.                                                                                   |
| Learning                | No uncontrolled self-editing. Changes must beat fixed tests, then canary, monitor, one-click rollback.                                                                                |
| Home services call data | Lead with Invoca 2026 (only 52% of callers reach a person) (verify); older figure: 27% unanswered.                                                                                    |
| "Strike" and "Tribe"    | Strike DM (strikedm.com) for fast lead response; TribeCRM (tribecrm.eu) for AI ideal-customer profiling. Do not depend on strike.co. (verify)                                         |

## 3. Product architecture: build once

| Layer                              | Purpose                                                                                                                                                                                                                      | Direction                                                                                                                                  |
|------------------------------------|------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|--------------------------------------------------------------------------------------------------------------------------------------------|
| 1\. Department Head (orchestrator) | Turns outcomes into tasks, delegates, keeps state, checks policy, monitors completion, escalates.                                                                                                                            | LangGraph (AgentScope trial); MCP and tool registry; Temporal or equivalent for durable jobs; Postgres.                                    |
| 2\. Tenant memory                  | Working memory, business memory (contacts, rules, SOPs, prices, vendors), evidence memory (actions, results, corrections, KPI impact). Every record tagged with client, source, time, confidence, sensitivity and retention. | Postgres plus pgvector as source of truth; Mem0 first; Graphiti where "what changed and when" matters.                                     |
| 3\. Knowledge and documents        | Client SOPs, policies, PDFs, websites, catalogs, plus a read-only industry knowledge base; every answer cites its source.                                                                                                    | RAGFlow for retrieval and knowledge compilation; Docling for local document reading.                                                       |
| 4\. Policy and compliance          | Consent, permissions, jurisdiction, sensitive data, money limits, professional restrictions.                                                                                                                                 | Policy-as-code before every tool call; Microsoft Presidio masks personal and health data before any outside model; immutable evidence log. |
| 5\. Connection registry            | Normalizes API, MCP, webhook, SIP, file and browser connectors; records scopes, cost, rate limits, region, compliance class and health.                                                                                      | Official API first, then reviewed MCP, then unified API, then controlled browser worker, then human queue.                                 |
| 6\. Model gateway                  | Routes by quality, risk, privacy, latency and cost.                                                                                                                                                                          | Open models for bulk work, frontier models for hard reasoning (Section 11).                                                                |
| 7\. Deterministic action layer     | Calculations, reconciliation, money, critical writes.                                                                                                                                                                        | Tested code; AI proposes and classifies around it.                                                                                         |
| 8\. Evaluation and learning        | Measures success, cost, policy, errors, KPI impact; corrections become labeled examples.                                                                                                                                     | Langfuse tracing; DSPy and GEPA proposals only behind fixed tests, canary and rollback.                                                    |
| 9\. Self-healing                   | Health checks on every connection; retry, switch connector, browser fallback, then human, with client alert. Nothing silently dropped.                                                                                       | Integration Doctor skill.                                                                                                                  |
| 10\. Human Specialist queue        | Exceptions, high-risk approvals, failed integrations, KPI movement.                                                                                                                                                          | Named specialist per account; Chatwoot (MIT core) as shared inbox.                                                                         |
| 11\. KPI and outcome engine        | Proves business value.                                                                                                                                                                                                       | Two-week baseline; outcome scorecards; results-linked pricing.                                                                             |
| 12\. Industry intelligence         | Weekly brief per client: payer, regulatory and industry changes, what the agent did, KPI scorecard.                                                                                                                          | Open Deep Research; Exa or Tavily search.                                                                                                  |

## 4. Autonomy model

| Level               | Agent authority                                                   | Examples                                                   |
|---------------------|-------------------------------------------------------------------|------------------------------------------------------------|
| 0 Observe           | Read, listen, summarize.                                          | Meeting notes, inbox classification, KPI reporting.        |
| 1 Recommend         | Prepare action; human decides.                                    | Suggested refund, legal intake next step, hiring evidence. |
| 2 Draft             | Create draft; approval before commit.                             | Proposal, patient message, quote, CRM update.              |
| 3 Act within policy | Routine reversible actions within explicit limits.                | Scheduling, reminders, approved CRM updates.               |
| 4 Orchestrate       | Department Head coordinates agents and systems with safe retries. | Lead to qualify to schedule to CRM to follow-up to report. |

No agent gets unlimited authority. Permissions are scoped by client, department, workflow, system, data type, money threshold and risk. Proven low-risk workflows graduate upward through measured performance.

## 5. Shared skill catalog

| Group                  | Core skills                                                                                                                                          | Research additions                                                                    | Leading providers                                                                                                                       |
|------------------------|------------------------------------------------------------------------------------------------------------------------------------------------------|---------------------------------------------------------------------------------------|-----------------------------------------------------------------------------------------------------------------------------------------|
| Marketing              | Content and campaigns, social, paid ads (budget changes approval-gated), SEO and AI-search visibility, reviews.                                      | Creative-to-revenue attribution, creator discovery, local SEO, competitor monitoring. | Google Ads, GA4, Search Console, Meta, LinkedIn, Google Business Profile, Semrush, DataForSEO, Klaviyo, Mautic, Higgsfield (connected). |
| Sales                  | Lead capture, receptionist, outreach (consent enforced centrally), CRM, proposals and booking.                                                       | Signal Scout, ICP and TAM Compiler, Contact-Cost Optimizer, Provider Benchmark.       | Client CRM (HubSpot, Salesforce, GoHighLevel, Pipedrive, Attio) or Twenty; PandaDoc, DocuSign, Cal.diy or Calendly, Stripe.             |
| Admin                  | Calendar, documents and forms, meetings and tasks, browser worker, research and reporting.                                                           | Integration Doctor, Decision and Evidence Log, daily operating cadence.               | Google Workspace, Microsoft 365, Nylas, Asana, ClickUp, Jira, Docling, browser-use, Stagehand.                                          |
| Communications         | Unified inbox, phone and voice, SMS, chat and WhatsApp, multilingual.                                                                                | Bring-your-own phone abstraction; regional routing.                                   | Section 6; Nylas; WhatsApp Business; Chatwoot; CosyVoice and Kokoro for low-cost voice.                                                 |
| Finance                | Receivables, payments and reconciliation, payables (release always permission-controlled), revenue reconciliation, reporting (read-only by default). | Revenue Leakage Hunter; deterministic matching before AI exception handling.          | QuickBooks, Xero, NetSuite via Codat or Merge; Stripe, PayPal, Square; Plaid; BILL, Ramp, Brex.                                         |
| Customer service       | Omnichannel support, triage, retention, returns and claims within limits, QA.                                                                        | Root-cause clustering, knowledge-gap detection, action-taking support.                | Client's Zendesk, Intercom, Gorgias, Freshdesk, HubSpot, or Chatwoot.                                                                   |
| Knowledge and learning | RAG, memory, SOPs, evaluation.                                                                                                                       | Knowledge Compiler, SOP Miner, versioned skills.                                      | RAGFlow, Mem0, Graphiti, Langfuse.                                                                                                      |
| Compliance             | Policy checks, approval gates, evidence.                                                                                                             | Compliance Preflight; Privacy Shield.                                                 | Presidio; policy-as-code.                                                                                                               |
| Cross-system           | Conversation-to-workflow, connection health, fallback.                                                                                               | API to browser to human self-healing path.                                            | Core engine.                                                                                                                            |

## 6. Bring-your-own communications

The dashboard asks "What phone system do you already use?" and connects it. Clients keep their numbers, routing and carrier. Phone provider and AI voice engine are separate, swappable layers.

| Client's system             | How the agent connects                                                                                                                                                                                                                                                                                                                                                                   |
|-----------------------------|------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| RingCentral (preferred)     | OAuth plus voice and SMS APIs and webhooks; SIP routing or call forwarding to the AI. RingCentral's AI Receptionist can connect to existing SIP phone systems (controlled availability). RingCentral MCP servers (verify).                                                                                                                                                               |
| Microsoft Teams Phone       | Direct Routing: the AI attaches as a SIP endpoint on the client's session border controller (dedicated number, overflow after about 20 seconds, or AI answers first). Or Microsoft's APIs: Graph calling bots or Azure Communication Services Teams Phone extensibility. Calling Plan and Operator Connect tenants cannot use Direct Routing. Respect Microsoft's media recording rules. |
| Zoom Phone                  | OAuth plus Phone APIs and webhooks (verify).                                                                                                                                                                                                                                                                                                                                             |
| Other PBX or contact center | 8x8, Dialpad, Vonage, Webex: SIP adapter or vendor API; call forwarding as the simplest fallback.                                                                                                                                                                                                                                                                                        |
| No business phone           | Baaraku provides a number via Telnyx or Twilio.                                                                                                                                                                                                                                                                                                                                          |

Voice engines: Retell (about \$0.07 to $0.31perminute,SIPtoanycarrier,self - serveBAA),Vapi($<!-- -->0.05 per minute platform fee plus models), Synthflow; OpenAI Realtime-style speech models; Pipecat and LiveKit Agents (open source) for cost and data control.

## 7. Data, signals and GTM intelligence

Data vendors are interchangeable sources behind Baaraku's cost router. Routing: client CRM and website, product or community signals, then job and technology signals, then ICP score, then web research, then paid contact enrichment, verification and outreach.

| Provider                                                      | Use                                                                                                                                              | Edge                                                                                               |
|---------------------------------------------------------------|--------------------------------------------------------------------------------------------------------------------------------------------------|----------------------------------------------------------------------------------------------------|
| TheirStack (connected)                                        | About 348k new job postings a day from 365k sources in 195 countries; 33k technologies across 12M companies; API and webhooks.                   | A company hiring a receptionist or bookkeeper is a ready buyer; this is Baaraku's own lead engine. |
| Clay                                                          | Enrichment marketplace with waterfalls and an AI research agent; free plan, paid from \$185 a month; 150+ to 200+ providers depending on source. | Test provider sequences before internalizing them.                                                 |
| Exa and Websets                                               | Search built for agents (from \$7 per 1,000 requests); lead lists from plain-English criteria.                                                   | Niche prospects other databases miss; powers the news agent.                                       |
| Ocean.io, Common Room, Unify, RB2B                            | Lookalikes, product and community signals, signal-triggered plays, website visitor identification (verify).                                      | Convert existing demand before buying cold data.                                                   |
| Surfe, FullEnrich, BetterContact, Icypeas, Crustdata, Trestle | Waterfall enrichment, live job-change signals, phone and identity verification (verify).                                                         | Pay for verified outcomes, not one database.                                                       |

## 8. Connection strategy

- **OAuth and API:** least-privilege scopes, encrypted refresh tokens in a vault, webhooks, idempotent writes.

- **MCP:** provider-published or Baaraku-reviewed servers, always wrapped in Baaraku policy and audit.

- **Webhooks and events:** new calls, emails, leads, payments, tickets, appointments and orders trigger workflows.

- **SIP and voice:** keep the client's number and carrier (Section 6).

- **File and data sync:** Drive, SharePoint, S3 and warehouse into tenant knowledge.

- **Browser automation:** isolated, allowlisted, evidence-captured fallback for authorized portals only.

- **Human queue:** pause and escalate when policy, confidence or connection health falls below threshold.

## 9. Open-source and license map

Architectural screening, not legal advice. A software-licensing attorney reviews yellow and red calls and each repository version before production use.

| Component                        | Role                                                 | License                                              | Decision                                        |
|----------------------------------|------------------------------------------------------|------------------------------------------------------|-------------------------------------------------|
| AgentScope                       | Multi-agent runtime, multi-tenancy, approvals        | Apache 2.0                                           | Green; trial in Phase 0                         |
| LangGraph, Langflow, Flowise     | Orchestration, visual workflows                      | MIT, MIT, Apache 2.0                                 | Green                                           |
| Coze Studio (ByteDance)          | Visual agent builder                                 | Apache 2.0                                           | Green; replaces Dify                            |
| Activepieces                     | Workflows; 280+ integrations usable as MCP tools     | MIT core                                             | Green core; replaces n8n                        |
| Pipecat, LiveKit Agents, Bolna   | Voice runtime                                        | BSD-2, Apache 2.0, MIT                               | Green                                           |
| Kyutai Unmute, Kokoro, CosyVoice | Speech; CosyVoice streams from 150 ms in 9 languages | MIT, Apache 2.0, Apache 2.0                          | Green                                           |
| browser-use, Stagehand           | Browser worker                                       | MIT                                                  | Green; default                                  |
| Mem0, Letta, Graphiti            | Memory                                               | Apache 2.0                                           | Green                                           |
| RAGFlow, Docling                 | Knowledge, document reading                          | Apache 2.0, MIT                                      | Green                                           |
| Microsoft Presidio               | Personal and health data masking                     | MIT                                                  | Green; core                                     |
| Medplum                          | FHIR healthcare data                                 | Apache 2.0                                           | Green                                           |
| Chatwoot, Cal.diy, Langfuse      | Inbox, scheduling, tracing                           | MIT (core)                                           | Green core                                      |
| Twenty CRM                       | CRM                                                  | AGPL with API exception; enterprise files commercial | Yellow: API boundary only                       |
| MaxKB                            | Knowledge agents                                     | GPL-3.0                                              | Yellow; prefer RAGFlow                          |
| MinerU                           | Document parsing                                     | Apache plus attribution and scale conditions         | Yellow; prefer Docling                          |
| Dify                             | Agent platform                                       | No multi-tenant use without written permission       | Red                                             |
| n8n                              | Workflows                                            | Sustainable Use License                              | Red                                             |
| Windmill                         | Workflows                                            | Restrictive managed-service terms (verify)           | Red                                             |
| TEN Framework                    | Voice                                                | Apache plus no competing with Agora                  | Red                                             |
| Skyvern, Firecrawl               | Browser, web extraction                              | AGPL-3.0                                             | Red to modify and host; use paid API or isolate |
| Nango                            | Connectors                                           | Elastic License                                      | Red to self-host as a service                   |
| Fish Speech                      | Voice cloning                                        | Custom community license                             | Red until confirmed                             |

**Unverified accelerators (verify license, security and maintenance before any reuse):** DentalPin, DentalDesk, Hospilot, Lavern, Judicex, Docassemble, OpenProperty, PropCore, fieldopt, AgentSDR, OpenOutbound, OpenOutreach, Relaticle, NocoBase, Marketing Agent OS, Mautic, Clira, Livia, EA Agent, AgentDesk, FusterAI, Reconcile, Books, ERP Agent AI.

## 10. Unified connector shortcuts

| Area                       | Shortcut                           | Why                                                                        |
|----------------------------|------------------------------------|----------------------------------------------------------------------------|
| Email, calendar, contacts  | Nylas                              | Gmail, Microsoft 365, Exchange, Yahoo, iCloud, IMAP through one API.       |
| General agent tools        | Composio                           | 1,000 to 1,500+ apps with managed logins and MCP.                          |
| Accounting, ATS, HR        | Merge, Codat, Kombo                | Normalized models instead of vendor-by-vendor work.                        |
| Dental and medical systems | NexHealth Synchronizer             | One API across 15+ systems; about \$0.10 per call; free sandbox.           |
| Property management        | Propexo                            | One API across Yardi, RealPage, Entrata, MRI, AppFolio, Buildium and more. |
| Payer transactions         | Stedi                              | Real-time eligibility, claims and status via JSON and X12 APIs.            |
| Real estate MLS            | Repliers MCP or approved MLS feeds | Live listing search, subject to MLS rights (verify).                       |
| Insurance policy data      | Canopy Connect                     | Consumer-permissioned policy data (verify).                                |

## 11. Model economics

| Model                                              | License    | Price per million tokens, input / output (July 2026) | Use                                     |
|----------------------------------------------------|------------|------------------------------------------------------|-----------------------------------------|
| DeepSeek V4 Flash / Pro                            | MIT        | \$0.14 / \$0.28; \$0.435 / \$0.87                    | Bulk drafts, summaries, classification. |
| Qwen 3.x (Alibaba)                                 | Apache 2.0 | Qwen3.6 Plus about \$0.33 / \$1.95 (promo)           | Self-hosting; multilingual.             |
| GLM-5.2 (Z.ai)                                     | MIT        | About \$1.40 / \$4.40                                | Long multi-step agent tasks.            |
| Frontier (OpenAI, Anthropic, Google, Azure-hosted) | Commercial | Varies                                               | Hard reasoning, client-facing quality.  |

**Rule:** health and legal data go only to providers that sign a BAA or to models Baaraku self-hosts in the US, never to an overseas API.

## 12. The 15 industry packs

### 1. Dental (first pack)

| **Department Head** | Dental Operations Director                                                                                                                                                                                                                  |
|---------------------|---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| **Outcome**         | Never lose a patient to an overloaded front desk; fill chairs, recover cancellations, reactivate patients, complete verification.                                                                                                           |
| **Pain data**       | 82% of dentists cite late cancellations and no-shows as a reason schedules are not full (ADA HPI); ADA targets 5% or less no-shows and 90% of hygiene patients pre-booked; State of Dental 2026: no-shows the top stressor at 58% (verify). |
| **Core skills**     | Voice and front desk; scheduling and waitlist; insurance verification; recall and reactivation; treatment follow-up; collections and reviews; QA.                                                                                           |
| **Systems**         | NexHealth (Dentrix, Open Dental, Eaglesoft, Curve, Denticon); CareStack, tab32; Weave; Stedi; client phone; payments.                                                                                                                       |
| **KPIs**            | No-show rate; utilization; hygiene pre-booking; recall recovery; verification turnaround; response time.                                                                                                                                    |
| **Edge**            | Pearl (FDA-cleared 2D and 3D dental X-ray AI) as a partner: clinician-approved findings feed treatment-plan follow-up.                                                                                                                      |

### 2. Home Services

| **Department Head** | Service Operations Director                                                                                                                 |
|---------------------|---------------------------------------------------------------------------------------------------------------------------------------------|
| **Outcome**         | Never miss a lead; answer, qualify, book, dispatch, recover unbooked estimates.                                                             |
| **Pain data**       | Invoca 2026: only 52% of callers reach a person; 55% of businesses never ask the lead to book (verify). CallRail 2025: 14% of calls missed. |
| **Core skills**     | Lead intake; booking; dispatch; updates; estimate recovery; memberships; reviews; collections; revenue leakage checks.                      |
| **Systems**         | Housecall Pro first (public REST API, webhooks); Jobber; ServiceTitan; FieldEdge; Workiz; QuickBooks; maps; BYO phone.                      |
| **KPIs**            | Answered-call rate; speed to lead; booking conversion; technician utilization; estimate recovery; repeat business.                          |
| **Edge**            | Avoca (800+ customers, about \$1B valuation) proves demand; Baaraku adds human dispatcher backup and pricing for 1 to 10 truck shops.       |

### 3. Property Management

| **Department Head** | Property Operations Director                                                                                                                                                         |
|---------------------|--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| **Outcome**         | Fast leasing and tenant response; after-hours maintenance triage is the headline workflow.                                                                                           |
| **Pain data**       | Buildium: maintenance (32%) and profitability (31%) among top challenges; 84% of renters expect a reply within 24 hours (verify). Labor is roughly 40 to 45% of revenue (IBISWorld). |
| **Core skills**     | Leasing; tenant communications; maintenance triage; vendor dispatch; rent follow-up; renewals and inspections; owner reporting.                                                      |
| **Systems**         | Propexo; Buildium; AppFolio; Rent Manager; Entrata; Yardi only with client's license. Fair Housing controls mandatory.                                                               |
| **KPIs**            | Lead response; vacancy days; maintenance resolution; delinquency; renewal rate; tenant SLA.                                                                                          |
| **Edge**            | EliseAI (about 10% of US apartments, \$2.2B valuation) proves repair triage and self-guided tours; Baaraku targets small and mid-size managers.                                      |

### 4. E-commerce

| **Department Head** | Commerce Operations Director                                                                                                                                                                              |
|---------------------|-----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| **Outcome**         | Run support, orders, returns, catalog, inventory exceptions, marketplaces and retention.                                                                                                                  |
| **Pain data**       | About 70% of carts are abandoned (Baymard); NRF projects \$849.9B in 2025 US returns (verify).                                                                                                            |
| **Core skills**     | Support; orders and returns; catalog; inventory and suppliers; marketplace ops; retention; payout reconciliation.                                                                                         |
| **Systems**         | Shopify (Admin API, AI Toolkit, Storefront MCP); WooCommerce; Amazon; Walmart; Gorgias or Zendesk; ShipStation; Loop; Klaviyo; Stripe. Approval gates on price, inventory and refunds. Pilot on Taranara. |
| **KPIs**            | Resolution time; unresolved orders; refund rate; stockouts; repeat purchase; marketplace health.                                                                                                          |
| **Edge**            | AI-shopping readiness and cart recovery; separate China marketplace pack through approved partners only.                                                                                                  |

### 5. Legal

| **Department Head** | Legal Operations Director                                                                                                        |
|---------------------|----------------------------------------------------------------------------------------------------------------------------------|
| **Outcome**         | Recover missed intake; move prospects to consultation and matter opening. No autonomous legal advice.                            |
| **Pain data**       | Legal businesses miss about 28% of calls (CallRail 2025); 46% of consumers would consult AI before a lawyer (Clio 2026, verify). |
| **Core skills**     | Intake and qualification; scheduling; conflict and matter workflow; documents; client updates; billing; QA and confidentiality.  |
| **Systems**         | Clio first (OAuth APIs); MyCase; Filevine; Lawmatics; DocuSign; LawPay; Docassemble. Deadlines human-verified.                   |
| **KPIs**            | Recovered leads; response time; consultations booked and shown; matter-opening time; missing documents; collections.             |
| **Edge**            | EvenUp (2,000+ firms, above \$2B) proves document assembly; Baaraku owns intake and workflow and partners on drafting.           |

### 6. Medical / Healthcare

| **Department Head** | Healthcare Operations Director                                                                                                                                                                                                    |
|---------------------|-----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| **Outcome**         | Start narrow: eligibility and benefits, prior authorization, referrals.                                                                                                                                                           |
| **Pain data**       | About 40 prior auths and 13 staff hours per physician per week; 40% have staff dedicated to prior auth (AMA 2025). 64% of practices short-staffed; top automation wants: scheduling 49%, insurance verification 46% (Weave 2026). |
| **Core skills**     | Eligibility; prior auth and referrals; patient access; follow-up; billing coordination; QA and compliance.                                                                                                                        |
| **Systems**         | SMART on FHIR plus vendor APIs (Epic and athenahealth mix FHIR with proprietary scheduling); NexHealth where supported; Stedi; Medplum. BAA with every vendor touching patient data.                                              |
| **KPIs**            | Eligibility turnaround; prior-auth backlog and cycle time; appointment response; hours recovered; exception rate.                                                                                                                 |
| **Edge**            | Infinitus (\$102.9M raised, 4M+ calls) proves the insurer-calling skill; Baaraku pairs it with Presidio masking and a human healthcare specialist.                                                                                |

### 7. Insurance

| **Department Head** | Insurance Operations Director                                                                                    |
|---------------------|------------------------------------------------------------------------------------------------------------------|
| **Outcome**         | Faster lead response, quote intake, service, renewals and claim status for independent agencies.                 |
| **Pain data**       | Of 150 tested agencies, 6% answered a new lead within 5 minutes and 34% never replied (AgencyZoom).              |
| **Core skills**     | Lead intake; phone; service inbox; policy and claim status; renewals; documents; commission reconciliation.      |
| **Systems**         | Applied Epic; AMS360; HawkSoft; EZLynx; AgencyZoom; carrier portals via browser worker; Canopy Connect (verify). |
| **KPIs**            | Speed to lead; quote-intake completion; retention; service SLA; renewals; reconciliation exceptions.             |
| **Edge**            | Sixfold serves carriers (underwriting); Baaraku serves agencies. Licensed humans keep advice and binding.        |

### 8. Accounting / CPA

| **Department Head** | Finance Operations Director                                                                                              |
|---------------------|--------------------------------------------------------------------------------------------------------------------------|
| **Outcome**         | Cut manual document, reconciliation, AR, AP and close work; professional judgment stays human-reviewed.                  |
| **Pain data**       | US accountants and auditors fell from 1.58M to 1.45M in a year (BLS 2025).                                               |
| **Core skills**     | Client inbox; documents; receivables; reconciliation; payables; close; reporting; deadlines.                             |
| **Systems**         | QuickBooks; Xero; NetSuite; BILL; Ramp; Karbon; TaxDome; Codat or Merge; Docling.                                        |
| **KPIs**            | Close cycle; unmatched transactions; AR aging; document turnaround; hours recovered.                                     |
| **Edge**            | Basis (\$1.15B) serves large firms; Baaraku serves small firms and bookkeepers, with its acquisition plan as a test bed. |

### 9. Real Estate

| **Department Head** | Real Estate Operations Director                                                                                                 |
|---------------------|---------------------------------------------------------------------------------------------------------------------------------|
| **Outcome**         | Respond to leads, nurture the database, coordinate showings and transactions.                                                   |
| **Pain data**       | 68% of web inquiries to 21 large brands got no reply within 24 hours; 10% heard from an agent within an hour (Pied Piper 2026). |
| **Core skills**     | Listing content; lead capture; nurture; CRM; showings; transaction documents; reactivation.                                     |
| **Systems**         | Follow Up Boss; Lofty; kvCORE; Repliers or approved MLS feeds (verify); DocuSign.                                               |
| **KPIs**            | Lead response; appointment rate; nurture conversion; reactivation; transaction SLA.                                             |
| **Edge**            | No confirmed AI-native leader yet: open lane.                                                                                   |

### 10. Recruiting / Staffing

| **Department Head** | Talent Operations Director                                                                  |
|---------------------|---------------------------------------------------------------------------------------------|
| **Outcome**         | Shorter hiring cycles and better candidate communication; humans make employment decisions. |
| **Pain data**       | Median time to fill: 39 days (SHRM 2025).                                                   |
| **Core skills**     | Job content; screening; follow-up; scheduling; documents; ATS updates; candidate QA.        |
| **Systems**         | Greenhouse; Lever; Ashby; Bullhorn; Workable; Merge or Kombo; TheirStack.                   |
| **KPIs**            | Time to screen; time to interview; candidate response; stage conversion.                    |
| **Edge**            | Paradox (now Workday) proves conversational hiring; build first on Baaraku's own hiring.    |

### 11. SaaS / Technology

| **Department Head** | Customer Operations Director                                                          |
|---------------------|---------------------------------------------------------------------------------------|
| **Outcome**         | Better onboarding, support, renewals and churn prevention from combined signals.      |
| **Pain data**       | 43% of SMB customer losses happen in the first 90 days (Focus Digital).               |
| **Core skills**     | Support; ticket resolution; onboarding; renewal and churn; CRM; subscription billing. |
| **Systems**         | HubSpot; Salesforce; Intercom; Zendesk; Jira; Stripe; PostHog; Common Room.           |
| **KPIs**            | Time to value; ticket SLA; adoption; churn; renewal; expansion.                       |
| **Edge**            | Renewal and Expansion Scout reasons across usage, support, billing and relationships. |

### 12. Marketing / Growth

| **Department Head** | Growth Operations Director                                                                                      |
|---------------------|-----------------------------------------------------------------------------------------------------------------|
| **Outcome**         | Governed cross-channel growth linking creative, spend, lead quality and revenue.                                |
| **Pain data**       | 70% of small business owners spend under 5 hours a week on marketing (Fiverr, about 6,000 businesses).          |
| **Core skills**     | Content; social; ads; SEO; reviews; lifecycle; attribution.                                                     |
| **Systems**         | Google Ads, GA4, Search Console; Meta; LinkedIn; HubSpot; Semrush; CMS; Clay; Activepieces; Mautic; Higgsfield. |
| **KPIs**            | Cost per lead; qualified leads; pipeline; revenue attribution.                                                  |
| **Edge**            | Cross-channel revenue learning plus Baaraku's design subscription team.                                         |

### 13. Sales / Lead Generation

| **Department Head** | Revenue Operations Director                                                                       |
|---------------------|---------------------------------------------------------------------------------------------------|
| **Outcome**         | Turn fresh signals into qualified pipeline at the lowest reliable data cost.                      |
| **Pain data**       | Sales reps spend 70% of their time on non-selling tasks (Salesforce 2024).                        |
| **Core skills**     | Signal Scout; ICP and TAM; research; contact resolution; qualification; outreach; CRM; proposals. |
| **Systems**         | TheirStack; Clay; Exa; Ocean; Common Room; Unify; RB2B; FullEnrich; client CRM, phone and email.  |
| **KPIs**            | Cost per qualified meeting; data cost per success; meeting rate; pipeline.                        |
| **Edge**            | Buy contact data only after fit and signal gates.                                                 |

### 14. Customer Service

| **Department Head** | Service Experience Director                                                                                                           |
|---------------------|---------------------------------------------------------------------------------------------------------------------------------------|
| **Outcome**         | Resolve, not just answer, across channels, with action tools and human escalation.                                                    |
| **Pain data**       | 74% of consumers expect 24/7 service (Zendesk 2026); only 14% of issues are fully solved in self-service (Gartner).                   |
| **Core skills**     | Omnichannel; triage; resolution; retention; returns and claims; QA; knowledge gaps.                                                   |
| **Systems**         | Zendesk; Intercom; Gorgias; Freshdesk; ServiceNow; Chatwoot; BYO phone.                                                               |
| **KPIs**            | First response; resolution; containment; CSAT; repeat contacts; escalation rate.                                                      |
| **Edge**            | Parloa (\$3B, Berlin; Allianz, SAP) proves enterprise demand; Baaraku brings it to small and mid-size businesses with a human backup. |

### 15. Executive / Operations

| **Department Head** | Executive Operations Director                                                                                              |
|---------------------|----------------------------------------------------------------------------------------------------------------------------|
| **Outcome**         | Turn inbox, calendar, meetings and systems into an operating cadence.                                                      |
| **Pain data**       | The average worker gets 117 emails and 153 Teams messages a day and is interrupted about every 2 minutes (Microsoft 2025). |
| **Core skills**     | Executive inbox; calendar; meeting commitments; research; documents; reporting; daily brief; decision log.                 |
| **Systems**         | Nylas; Microsoft Graph; Google APIs; Slack; Teams; Asana; ClickUp; CRM; finance.                                           |
| **KPIs**            | Commitment completion; inbox SLA; meeting follow-through; executive time recovered.                                        |
| **Edge**            | AI agent bundled with a human executive assistant.                                                                         |

Marketing, Sales, Customer Service and Executive also appear on the dashboard as "General business" so any company can sign up and pick skills.

## 13. Skills to add to the shared catalog

| Skill                                | What it does                                                                                                        | Where                                               |
|--------------------------------------|---------------------------------------------------------------------------------------------------------------------|-----------------------------------------------------|
| Signal Scout                         | Watches hiring, funding, job changes, technology, web and community activity; emits ranked "why now" events.        | Sales, marketing, recruiting                        |
| ICP and TAM Compiler                 | Learns from won and lost accounts; builds lookalikes.                                                               | Sales, real estate, insurance                       |
| Contact-Cost Optimizer               | Delays paid contact lookup until fit and intent pass; picks provider by region and hit rate.                        | Sales core                                          |
| Knowledge Compiler                   | Turns SOPs, PDFs, sites and tickets into procedures and reusable skills.                                            | All packs                                           |
| Integration Doctor                   | Detects expired logins, schema, webhook and rate-limit failures; degrades to alternate connector, browser or human. | All packs                                           |
| Provider Benchmark                   | Tests equivalent providers on accuracy, region, speed and cost per success.                                         | Platform core                                       |
| Compliance Preflight                 | Checks consent, jurisdiction, quiet hours, data class, money limits and professional rules before action.           | All packs                                           |
| Privacy Shield                       | Masks personal and health data before outside models (Presidio).                                                    | All packs                                           |
| Conversation-to-Workflow             | Turns calls, emails and meetings into CRM updates, invoices, tickets and tasks.                                     | All packs                                           |
| Revenue Leakage Hunter               | Matches operational events against invoices, payouts and the ledger.                                                | Finance, medical, dental, home services, e-commerce |
| Renewal and Expansion Scout          | Combines usage, support, billing and relationship changes.                                                          | SaaS, insurance, property, e-commerce               |
| SOP Miner                            | Learns from how specialists resolve exceptions; proposes skills behind test gates.                                  | Platform learning                                   |
| Regional Operator                    | Routes models, vendors, channels and compliance by country.                                                         | Global                                              |
| Decision and Evidence Log            | Records recommendation, evidence, policy check, approver, action, result.                                           | Regulated workflows                                 |
| Insurer Hold and IVR Agent           | Calls insurers, navigates menus, waits on hold, extracts verified answers (Infinitus pattern).                      | Medical, dental, insurance                          |
| Repair Triage Router                 | Rates urgency and routes tickets (EliseAI pattern).                                                                 | Property, home services                             |
| Self-guided Tour Coordinator         | Schedules tours and access, then follows up.                                                                        | Property, real estate                               |
| Conversational Candidate Coordinator | Screens structured criteria, schedules, keeps candidates informed (Paradox pattern).                                | Recruiting                                          |

## 14. Cost strategy

- Workflows: Activepieces core instead of per-task automation fees.

- Support: Chatwoot core instead of per-seat help desks for clients without one.

- Scheduling: Cal.diy instead of per-user booking tools.

- Documents: Docling instead of some paid OCR, with data kept local.

- Voice: Kokoro and CosyVoice for routine messages; premium voices for live, high-value calls.

- AI: DeepSeek or Qwen for bulk work; frontier models for hard reasoning (within the data-residency rule).

- Data: premium contact data only after signal and fit gates.

- Connectors: Nylas, Merge, Codat, NexHealth and Propexo instead of dozens of one-off integrations.

Self-hosting saves money only with engineering capacity to run, patch, secure and back up. Budget one DevOps hire, or start hosted and self-host as volume grows.

## 15. Build, buy or fork

| Decision                               | Capabilities                                                                                                                                                                                                                  |
|----------------------------------------|-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| Own as IP                              | Department Head; outcome and KPI model; tenant memory design; cost router; provider benchmark; compliance preflight; autonomy scoring; Human Specialist queue; evaluation and rollback; industry SOPs; revenue leakage logic. |
| Buy or rent                            | Systems of record; data rights; telephony; EHR, practice, property, MLS and carrier access; premium signals; managed voice in pilots.                                                                                         |
| Fork or self-host                      | Green-licensed components where margin, privacy or control materially improve.                                                                                                                                                |
| Avoid as core without commercial terms | Dify, n8n, Windmill, TEN Framework, Fish Speech, and AGPL components Baaraku would modify.                                                                                                                                    |

## 16. Build sequence

1.  **Phase 0, Foundation:** tenant isolation, identity and permissions, secrets, evidence log, approval center, model gateway, connection registry, KPI engine, Human Specialist console; AgentScope trial.

2.  **Phase 1, Dental pilot:** front desk, scheduling and waitlist, recall, verification, inbox, reviews; 3 practices, a named specialist each; managed voice.

3.  **Phase 2, Home Services:** reuse voice and scheduling; add dispatch, estimate recovery, memberships, revenue leakage checks.

4.  **Phase 3, Learning and economics:** fixed tests, tracing, provider benchmarking, cost router, SOP Miner, weekly brief, rollback; move voice to open source.

5.  **Phase 4:** Property Management and E-commerce.

6.  **Phase 5:** Legal, with attorney gates.

7.  **Phase 6:** Medical, after HIPAA operations, BAAs, security and payer and EHR reliability are proven.

8.  **Phase 7:** Insurance, Accounting, Real Estate, Recruiting, SaaS.

## 17. Dashboard and customer experience

Customers see **Industry Pack, Outcomes, Skills, Connections, Autonomy, KPI Scorecard**, not a wall of tools. Onboarding captures company profile, locations, specialty, desired outcomes, hours, escalation contacts, team, software stack, channels, SOPs, permissions, compliance needs and baseline KPIs. Baaraku recommends the smallest connection set, imports approved knowledge, tests in a sandbox, then goes live with low-risk quick wins (missed-call text-back, review requests, invoice reminders) before deeper skills.

Example: a dental practice picks "Reduce no-shows and recover cancellations." Baaraku activates Receptionist, Scheduling, Recall, Inbox and Reviews; connects NexHealth plus the practice's existing RingCentral line, Outlook, payments and reviews; sets approval rules; measures a two-week baseline; reports recovered appointments and revenue.

## 18. Non-negotiable guardrails

- Client memory is isolated; no client fact reaches another client.

- **HIPAA:** security review and a BAA with every vendor touching patient data; Presidio masking; health and legal data never sent to overseas APIs. Clinical judgment is never delegated.

- **Texas TRAIGA** (effective January 1, 2026): healthcare providers must disclose AI use in patient care; a disclosure line goes into every healthcare and dental script.

- **FCC (February 2024):** AI-generated voices count as artificial voices under the TCPA; outbound AI calls need prior express consent. **A2P 10DLC** registration for every client that texts from a regular US number. Consent, do-not-call, suppression and quiet hours enforced centrally.

- Legal agents give no independent legal advice; substantive communications and deadlines are human-verified.

- Housing workflows use explicit Fair Housing criteria and human oversight.

- Recruiting AI organizes evidence only; protected characteristics excluded; humans decide.

- Money movement, ledger logic and pricing, discount and refund thresholds use deterministic validation and approval.

- Browser automation is a controlled fallback, never the default.

- Every action is attributable: evidence, policy check, tool call, approval, result, KPI effect.

## 19. Positioning

Baaraku is not selling cheap virtual assistants or generic chatbots. It is building AI-enabled, industry-specialized remote operating departments that own measurable outcomes: software agents, client systems, industry workflow IP, governed autonomy, KPIs and a trained Baaraku specialist for exceptions.

## 20. Open items

1.  Software-licensing attorney review of yellow and red ratings and every unverified repository before reuse.

2.  Verify all (verify) items, especially RingCentral MCP servers, Zoom Phone APIs, Repliers, Canopy Connect and ChatGPT-sourced statistics, before external use.

3.  Choose the Phase 1 voice engine (Retell recommended).

4.  Run the AgentScope versus LangGraph trial in Phase 0.

5.  Pick the 3 dental pilot practices and assign named specialists.

6.  Budget the DevOps hire or a hosted-first plan.

7.  One more research pass for AI-native leaders in Real Estate, SaaS, Marketing and Executive.

## 21. Sources

- Source notes: Baaraku AI-Enabled VA & Industry Agent Portfolio (with ChatGPT blueprint and research); [<u>Claude Review</u>](https://docs.google.com/document/d/1l5juBLqq7GjfEjJESmooVSuzXeoEk9xzIiZXxPRVBY0/edit); Claude Skills and Integrations Map; [<u>Edge Stack</u>](https://docs.google.com/document/d/1Nm289ZxOGHLuF0ju3NmTW0-GLi6QKu4CeCiTxEjc0sY/edit); ChatGPT Final Agentic Workforce Blueprint.

- Pain data: [<u>AMA</u>](https://www.ama-assn.org/press-center/ama-press-releases/ama-survey-prior-authorization-reform-pledge-falls-short-physicians) · [<u>Weave 2026</u>](https://www.insurancebusinessmag.com/us/news/benefits/healthcare-practices-shortstaffed-wary-of-ai-survey-finds-586953.aspx) · [<u>ADA HPI (compiled)</u>](https://stealthagents.com/research/dental-office-administrative-workload-statistics-2026) · [<u>CallRail and Invoca (compiled)</u>](https://stealthagents.com/research/home-services-missed-call-revenue-statistics-2026) · [<u>Pied Piper 2026</u>](https://www.floridarealtors.org/news-media/news-articles/2026/10/real-estate-inquiries-often-fail-reach-agents) · [<u>BLS via CFO Dive</u>](https://www.cfodive.com/news/is-accounting-shortage-over-its-complicated-CPA/826771/) · [<u>AgencyZoom</u>](https://blog.hawksoft.com/speed-2-lead-case-study) · [<u>SHRM (compiled)</u>](https://www.pin.com/blog/recruitment-statistics/) · [<u>SaaS churn (compiled)</u>](https://www.gtm8020.com/blog/saas-churn-rate-statistics) · [<u>Fiverr</u>](https://www.fiverr.com/news/small-business-survey-2025) · [<u>Salesforce</u>](https://salesforce.com/news/stories/sales-ai-statistics-2024) · [<u>Zendesk and Gartner (compiled)</u>](https://stealthagents.com/research/customer-support-after-hours-coverage-statistics-2026) · [<u>Microsoft</u>](https://news.microsoft.com/de-ch/2025/06/17/new-microsoft-study-reveals-the-rise-of-the-infinite-workday-40-of-employees-check-email-before-6-a-m-evening-meetings-up-16/) · [<u>Baymard</u>](https://contentsquare.com/blog/shopping-cart-abandonment-rate-statistics/) · [<u>IBISWorld and Buildium</u>](https://www.wrk.com/blog/the-ultimate-guide-to-streamlining-back-office-operations-with-workflow-automation-for-appfolio-buildium-and-yardi-users)

- Phones: [<u>Teams Phone extensibility</u>](https://learn.microsoft.com/en-us/azure/communication-services/concepts/interop/tpe/teams-phone-extensibility-capabilities) · [<u>Teams Direct Routing for AI</u>](https://www.famulor.io/blog/connect-microsoft-teams-phone-to-an-ai-voice-agent) · [<u>RingCentral AI Receptionist</u>](https://www.ringcentral.com/us/en/blog/?p=60429) · [<u>Voice engine pricing</u>](https://www.morphllm.com/best-ai-voice-agent-platforms) · [<u>10DLC</u>](https://telnyx.com/resources/what-is-10dlc)

- Connectors: [<u>NexHealth</u>](https://synchronizer.nexhealth.com/) · [<u>Stedi</u>](https://www.stedi.com/docs/healthcare) · [<u>Clio</u>](https://docs.developers.clio.com/) · [<u>Propexo</u>](https://propexo.com/unified-api/) · [<u>Housecall Pro</u>](https://supergood.ai/api-report-card/housecall-pro) · [<u>Shopify MCP</u>](https://peliqan.io/blog/shopify-mcp/) · [<u>Composio</u>](https://composio.dev/blog/composio-vs-merge-ai-agent-integration) · [<u>Nylas</u>](https://developer.nylas.com/) · [<u>Codat</u>](https://docs.codat.io/integrations/accounting/overview/)

- Licenses and open source: [<u>Dify</u>](https://github.com/langgenius/dify/blob/main/LICENSE) · [<u>n8n</u>](https://github.com/n8n-io/n8n/blob/master/LICENSE.md) · [<u>Windmill</u>](https://github.com/windmill-labs/windmill/blob/main/LICENSE) · [<u>TEN</u>](https://github.com/TEN-framework/ten-framework/blob/main/LICENSE) · [<u>MinerU</u>](https://github.com/opendatalab/MinerU/blob/master/LICENSE.md) · [<u>Twenty</u>](https://github.com/twentyhq/twenty/blob/main/LICENSE) · [<u>Firecrawl</u>](https://github.com/firecrawl/firecrawl) · [<u>Nango</u>](https://github.com/NangoHQ/nango) · [<u>Fish Speech</u>](https://github.com/fishaudio/fish-speech) · [<u>AgentScope</u>](https://github.com/agentscope-ai/agentscope) · [<u>Coze Studio</u>](https://github.com/coze-dev/coze-studio) · [<u>Activepieces</u>](https://github.com/activepieces/activepieces) · [<u>browser-use</u>](https://github.com/browser-use/browser-use) · [<u>Stagehand</u>](https://github.com/browserbase/stagehand) · [<u>Graphiti</u>](https://github.com/getzep/graphiti) · [<u>RAGFlow</u>](https://github.com/infiniflow/ragflow) · [<u>Docling</u>](https://github.com/docling-project/docling) · [<u>Presidio</u>](https://github.com/microsoft/presidio) · [<u>Medplum</u>](https://github.com/medplum/medplum) · [<u>Chatwoot</u>](https://github.com/chatwoot/chatwoot) · [<u>Cal.diy</u>](https://github.com/calcom/cal.com) · [<u>Langfuse</u>](https://github.com/langfuse/langfuse) · [<u>Unmute</u>](https://github.com/kyutai-labs/unmute) · [<u>Kokoro</u>](https://github.com/hexgrad/kokoro) · [<u>CosyVoice</u>](https://github.com/FunAudioLLM/CosyVoice) · [<u>Bolna</u>](https://github.com/bolna-ai/bolna) · [<u>MaxKB</u>](https://github.com/1Panel-dev/MaxKB)

- Models and data: [<u>Qwen, DeepSeek, GLM</u>](https://techsy.io/en/blog/qwen-vs-deepseek-vs-glm) · [<u>TheirStack</u>](https://theirstack.com/en/docs/what-is-theirstack) · [<u>Clay</u>](https://crustdata.com/reviews/clay) · [<u>Exa</u>](https://thegtmdirectory.com/tools/exa)

- AI-native leaders: [<u>Infinitus</u>](https://www.mobihealthnews.com/news/infinitus-systems-raises-515m-automating-healthcare-calls) · [<u>Pearl</u>](https://hellopearl.com/news/pearl-becomes-first-dental-ai-company-cleared-by-fda-for-both-2d-and-3d-imaging) · [<u>EvenUp</u>](https://fortune.com/2025/10/07/exclusive-evenup-raises-150-million-series-e-at-2-billion-valuation-as-ai-reshapes-personal-injury-law) · [<u>EliseAI</u>](https://siliconangle.com/2025/08/20/property-management-startup-eliseai-nabs-250m-2-2b-valuation/) · [<u>Avoca</u>](https://fortune.com/2026/04/27/avoca-ai-agents-missed-calls-hvac-plumbing-roofing-kleiner-perkins-chen-shrivastava-braswell/) · [<u>Sixfold</u>](https://fintech.global/2026/01/30/insurtech-firm-sixfold-secures-30m-to-advance-ai-underwriting/) · [<u>Basis</u>](https://siliconangle.com/2026/02/24/ai-accounting-startup-basis-secures-100m-1-15b-valuation-firms-adopt-agent-based-workflows/) · [<u>Paradox</u>](https://newsroom.workday.com/2026-01-08-Paradox-Conversational-Applicant-Tracking-System-ATS-Now-Available-Through-Workday,-Helping-Organizations-Hire-Frontline-Workers-Faster?asPDF=1) · [<u>Parloa</u>](https://techcrunch.com/2026/01/15/parloa-triples-its-valuation-in-8-months-to-3b-with-350m-raise)

- Compliance: [<u>Texas TRAIGA</u>](https://www.hklaw.com/en/insights/publications/2025/06/texas-enacts-comprehensive-ai-governance-laws) · [<u>FCC AI voice ruling</u>](https://wiley.law/alert-FCC-Extends-Regulatory-Reach-Over-AI-Announces-TCPA-Restrictions-Cover-AI-Generated-Voices-in-Outbound-Calls)

- ChatGPT research anchors (not re-checked by Claude): State of Dental 2026, Invoca 2026, Buildium 2026/2027, NRF 2025, Clio 2025/2026, CPA.com and BILL 2025, NAR 2025, McKinsey HR Monitor 2026, Salesforce 2026, Genesys 2026.
