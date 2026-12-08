# Prove and Launch: Adding Agents to the Interface

2026-12-07 · Ajibola

Agents shouldn't become a fifth item piled onto the menu. Rebuild the menu around one steady frame where each department is a space you switch into. Then add agents in two places: their own space to hire and manage them, and as "teammates" inside every department they work for.

## What I found in the current design

I read the MiroFish Enterprise canvas: its screens, its menu for each role, and its colours and type.

**Current menus:**

| Role | Menu today | Items |
|---|---|---|
| Company owner | Company (HQ, Approvals) · Research (2) · Marketing (3) · Sales (12) · Admin (9) | 28 |
| Sales manager | Approvals · Sales (12) · Admin (8) | 21 |
| Research manager | Approvals · Research · Use cases | 3 |
| Marketing manager | Approvals · Marketing · Ad campaigns · Lead lists · Marketing pipeline | 5 |
| Sales rep | My work · Sales (10) | 11 |
| Research or marketing member | My work plus 1–3 department pages | 2–4 |
| Super admin (Platform console) | Overview · Businesses · Products & partners · Plans & pricing · Integrations · Provider routing · Customer data oversight · Security alerts · System health · Audit log | 10 |

**What's already strong, so keep it:**

- **A clear look:** off-white background, black ink, lime accent, Anton headlines, Inter for the interface, and a separate violet for anything simulated.
- **Menus shaped by role.** Each person sees only their department.
- **Labelled AI actions.** Every activity says whether it was automatic, suggested by AI, or approved by a person. That's exactly the trust pattern agents need.
- **Building blocks agents can reuse:** Human Review, Approvals, Outcomes ("Results as a Service"), Autopilot, and a shared wallet.
- **Honest demo labels** ("Fictional data. Provider connections simulated.") and blocked pages that explain why.

**What breaks when agents are added:**

1. **The owner's menu is already 28 items.** Sales alone has 12. Adding Agents in the same way pushes it past 35, more than anyone can scan.
2. **AI is scattered.** Autopilot lives under Sales, AI follow-up presets sit on the Sales overview, and the AI sales assistant is on calls. A business that buys only agents has no clear home for them.
3. **Departments are hard-wired.** HQ says "Three departments, one flow" and the invite form only offers Research, Marketing and Sales. An agents-only client like a dental practice doesn't fit.
4. **The layout shifts between departments.** You said everything moves when you switch, and the menu length varies a lot between them. The frame should stay still while only the content changes.
5. **The old name is still in the interface:** MiroFish, not Prove and Launch.
6. **No Baaraku specialist role** yet: the person behind every client's agents.

## The fix: one steady frame, departments as spaces

The pattern comes from products people already know, like Slack workspaces, Notion teamspaces and Linear teams. The frame never moves; you switch which space you're in.

**1. One steady frame on every screen, for every role**

- **Top bar, always the same:** company name and logo (the client's brand in the branded app), search (⌘K), Approvals with a count, notifications, wallet, and profile.
- **Left rail, always the same width and position:** a short space switcher at the top, then only the pages of the space you're in. Switching spaces swaps the list below without moving or resizing the rail.
- **Content area:** fixed max width, same page header pattern (title, one-line purpose, one main action).

**2. Spaces instead of one long menu**

| Space | What it's for | Shown when |
|---|---|---|
| **Home** | Today: what needs you, results so far, what your agents and team did | Always |
| **Research** (Prove) | Test ideas, ads, reactions and markets | Company bought Prove and the person has access |
| **Marketing** | Campaigns, lead lists, messages (text and email) | Company bought Prove or Launch, and the person has access |
| **Sales** (Launch) | Sales Floor, pipeline, inbox, meetings, sequences | Company bought Launch and the person has access |
| **Agents** (Run) | Hire, set up, watch and manage agents | Company bought Run, or the person works with an agent |
| **Admin** | Team, connections, compliance, billing, settings | Owner and co-admins |

A person with access to one space never sees the switcher. They land straight in their space, with nothing to choose.

**3. Agents appear in two ways**

- **As a space:** the place to hire agents, connect them, set their limits and see their results.
- **As teammates inside each department:** an agent working for Sales shows up on the Sales Floor with its own lane, its activity in the Sales feed and its drafts in Approvals. Marketing and Research work the same way. People don't leave their department to work with agents.

**4. Results and Approvals are company-wide**

Outcomes moves out of Sales and becomes **Results** on Home: one scorecard for research predictions, sales outcomes and agent results. Approvals is one inbox for everything that needs a person, filtered by department.

**5. Tidy the long lists**

- **Sales (12 items → 6):** Floor, Pipeline, Inbox, Meetings, Sequences, Setup. Setup holds Campaigns, Knowledge, Listening, Enrichment and Autopilot as tabs.
- **Admin (9 items → 6):** Team & roles, Connections, Compliance, Human review, Reports, Billing & wallet. Rep continuity goes into Team, and Email & deliverability into Connections.

## New menus for every role

No list in the left rail goes over 7 items. What each person sees depends on what the company bought (Prove, Launch, Run) and on their role.

| Role | Spaces they can switch to | Agents space pages |
|---|---|---|
| **Super admin** (Platform console) | One console, no spaces: Overview, Businesses, **Agent marketplace**, **Specialists**, Plans & pricing, Integrations, Provider routing, Data oversight, Security, System health, Audit log (grouped as Customers, Products, Platform) | Agent marketplace: publish and version packs. Specialists: assign and see workload. Agent health and cost per result on Overview |
| **Baaraku specialist** (new) | One console: Exceptions queue, My clients, Scorecards | Sees only assigned clients' agents, exceptions and evidence |
| **Company owner** | Home, Research, Marketing, Sales, Agents, Admin (only what's bought) | Overview, Marketplace, My agents, Autonomy & limits, Connections, Results |
| **Co-admin (department head)** | Home plus their department, and Agents filtered to agents working for that department | My agents (their department), Autonomy & limits for those agents |
| **Research or marketing member** | Home (My work) plus their department | No Agents space; agents appear as teammates inside their department |
| **Sales rep** | Home (My work) plus Sales | No Agents space; agents appear on the Sales Floor and in follow-ups |
| **Agents-only client** (e.g. dental practice) | Home, Agents, Admin, with no switcher if that's all they bought | Same as owner; Home becomes "Today" for their agents |
| **Front-desk staff in an agents-only client** | Home only | Today's hand-offs, approvals assigned to them, the agent's daily summary |

## How agents appear in each role's day

| Role | Where they meet agents | What they do there |
|---|---|---|
| **Super admin** | Overview cards: agents live, results delivered, cost per result, margin, failing connections. Agent marketplace. Specialists | Publish a pack, assign a specialist to a new client, step in when an agent fails across clients |
| **Specialist** | Exceptions queue, ranked by risk and waiting time | Take over a conversation, approve or fix a risky action, write the weekly scorecard |
| **Owner** | Home: "Your agents today" (results, what they did, what needs you). Agents space for hiring and limits | Hire an agent, approve the baseline, change limits, read results, message the specialist |
| **Research** | "Send to agent" on a winning result; an agent card showing "Using your winning message since Dec 4 · bookings +12%" | Push tested messages into agents' scripts and see whether the prediction held |
| **Marketing** | Campaigns tab: agents that follow up on campaign leads by text or email | Approve agent message templates; see replies the agents handled |
| **Sales manager** | Sales Floor: an agent lane next to the reps; Autopilot settings in Sales Setup | Decide which leads agents work and which go to reps; review hand-offs |
| **Sales rep** | My work: "Your agent warmed up 4 leads; 2 want a call today" | Pick up hand-offs with the full conversation attached |
| **Front-desk staff** | Today: appointments the agent recovered, two approvals waiting, a note from the specialist | Approve or decline in one tap, with a reason |
| **The client's customer** (patient, lead, candidate) | Phone, text, email, website chat. Never the app | Get answered fast, with a clear AI disclosure and a way to reach a person |

## Hiring and using an agent

Six steps, one question per screen, and a clear finish line at each step.

1. **Choose a result.** In the marketplace the owner picks a result, not a tool. For example: "Reduce no-shows", "Never miss a lead", "Fill open roles faster". Each card shows what the agent does, what it needs, and the base fee plus bonus terms.
2. **Connect what it needs.** Plain questions, one at a time: "What phone system do you use?" "Where do you keep appointments?" "Which email do customers write to?" Each answer opens a one-click connection. Anything optional can wait.
3. **Set the limits.** Hours, channels, money and discount rules, and what always needs approval. Safe defaults are pre-filled; the owner only changes what they want.
4. **Teach it the business.** Upload or paste prices, policies and FAQs. The agent shows back what it understood ("Cancellation fee: $50 under 24 hours. Correct?").
5. **Baseline.** Two weeks of watching only, with a progress bar. Then the owner approves the starting numbers and the target.
6. **Go live with quick wins.** Low-risk actions first, such as missed-call text-back, reminders and review requests. Bigger actions unlock as the agent earns trust.

**What each pack needs connected (the minimum to start):**

| Pack | Must connect | Nice to have |
|---|---|---|
| Dental | Phone (RingCentral or forwarding), practice system via NexHealth, email | Payments, reviews, website chat |
| Home services | Phone, job software (Housecall Pro or Jobber), calendar | QuickBooks, reviews, maps |
| Property management | Phone, property software (via Propexo), email | Maintenance vendors, payments |
| E-commerce | Store (Shopify), help desk or email | Shipping, Klaviyo, marketplaces |
| Hiring | ATS (via unified ATS API), phone, calendar | License checks, background checks |
| General business | Phone or website chat, email, calendar | CRM, payments |

If the client has none of a required system (no business phone, for example), the flow offers ours, such as a Telnyx number.

## Agent interface patterns

These are the building blocks to design once and reuse everywhere agents appear.

| Pattern | What it shows | Rule |
|---|---|---|
| **Agent card** | Name and role ("Lawrence · Dental front desk"), status, the result it owns, progress vs target, its specialist | Status is always one of: Setting up, Learning (baseline), Working, Needs you, Paused |
| **Agent identity** | Each agent has a US first name per industry (e.g. "Lawrence · Dental front desk"), plus a small agent mark next to every action, distinct from people's avatars | The name is friendly, but the agent is always labelled "AI agent" in the app and says it's an AI assistant to customers |
| **Activity feed** | Each action with the existing labels: Automatic, Suggested by AI, Approved by a person | Every line links to its evidence (call, text, record changed) |
| **Approvals** | One inbox for everything waiting: agent drafts, research and sales items | Approve, edit or decline in one tap; declining asks for a reason, which the agent learns from |
| **Autonomy dial** | For each action: Watch, Suggest, Draft, Act within limits | Shown as a simple 4-step control; "earned" suggestions appear as a card: "Reminders were approved 40 times with no edits. Let the agent send them on its own?" |
| **Why** | "Why did the agent do this?": the rule, the data and the confidence | Available on every agent action |
| **Hand-off** | "Take over" on any live conversation; "Send to a person" from the agent | The customer is told politely when a person joins |
| **Undo** | Undo on reversible actions for a short window | Anything not reversible needs approval first |
| **Pause** | One switch per agent and one company-wide | Always one tap away; pausing never loses work |
| **Results scorecard** | Baseline, target, current, evidence count, bonus earned | Same design for agents, research and sales |
| **Empty and blocked states** | What this page is for and the next step ("Connect your phone to start") | Never a blank page; never a dead end |

Visual rules: use the existing tokens. Lime is for the main action and "working" states, violet stays for simulated or AI-predicted content, and red only for real problems. Status always shows a word next to the colour, never colour alone.

## Decisions so far

- **Agents are part of Prove and Launch**, shown as the Agents space. There's no separate product name.
- **Each agent has a US first name per industry**, for example Lawrence for the dental front desk. Every agent is always labelled as an AI agent.
- **Fees:** decided after testing.
- **Voice:** reuse the voice integration already built into Prove and Launch.
- **Market:** US first.
- **Specialists:** each Baaraku specialist looks after a group of client businesses. Start the pilot at about 10–15 clients per specialist and adjust from real workload.

## Skills to turn on before designing

Most are already installed. Turn on the Anthropic **Design** plugin if it isn't on yet.

| Order | Skill | Used for |
|---|---|---|
| 1 | ux-superpowers: `ux-discover`, `persona-builder`, `jobs-to-be-done`, `user-journey` | Personas and journeys for every role before any screen |
| 2 | superpowers: `brainstorming`, `writing-plans` | Agree the plan before designing |
| 3 | Design (Anthropic): `design-critique`, `design-system`, `ux-copy` | Critique the current canvas, extend the design system, plain-language copy |
| 4 | VectorLab: `page-patterns`, `surfaces`, `empty-states`, `verbs`, `keyboard`, `viewports`, then `ux-audit` | Page structure, states, button wording, accessibility, mobile |
| 5 | audit-suite: `make-interfaces-feel-better`, `emil-design-engineering`, `web-animation-design`, `audit-as-ux-eng`, `audit-as-a11y-eng` | Polish, motion, final UX and accessibility review |
| 6 | ux-superpowers: `ux-validate` | Check the final design against the personas and journeys |

## The design prompt

Open the MiroFish Enterprise canvas in Claude, attach this doc and `agents-product-design.md`, then paste:

```
You are redesigning the Prove and Launch interface (currently labelled MiroFish) to add AI agents. Work as one team of three: a product lead held to Linear and Stripe standards, a UX lead held to Nielsen Norman Group heuristics and WCAG 2.2 AA, and a service designer who owns the end-to-end journey for every role.

Turn on and use, in order: ux-superpowers (ux-discover, persona-builder, jobs-to-be-done, user-journey), superpowers (brainstorming, writing-plans), Design (design-critique, design-system, ux-copy), VectorLab (page-patterns, surfaces, empty-states, verbs, keyboard, viewports, ux-audit), audit-suite (make-interfaces-feel-better, emil-design-engineering, web-animation-design, audit-as-ux-eng, audit-as-a11y-eng), and ux-validate at the end.

Read the attached "Adding Agents to the Interface" doc and "agents-product-design.md" in full, then study every screen and every role's menu in this canvas.

GOAL
Anyone who signs in (super admin, Baaraku specialist, company owner, co-admin, researcher, marketer, sales manager, sales rep, front-desk staff) knows within five seconds where they are, what needs them, and what to do next. Agents feel like part of the team, not a bolted-on feature.

RULES THAT DON'T CHANGE
- Keep the current look exactly: tokens in mf.css (off-white #F8F7F4, ink #111111, lime #D5F500 for primary actions, violet #4B3FC4 only for simulated or AI-predicted content, alert red only for real problems), Anton for display, Inter for interface, JetBrains Mono for numbers. Improve detail; never restyle.
- Rename MiroFish to Prove and Launch in all user-facing text.
- Keep what works: role-based menus, the Automatic / Suggested by AI / Approved by a person labels, Human Review, Approvals, demo labels, and blocked pages that explain why.

STEP 1: UNDERSTAND BEFORE DESIGNING
Produce, and wait for my approval:
a) A persona and job-to-be-done for each role listed in GOAL, including an agents-only client (a dental practice) and the client's customer.
b) A current-state journey per role through this canvas, marking every point of confusion, dead end and layout shift.
c) Three lists: What exists / What is missing / What we must build next.

STEP 2: THE NEW FRAME
- One steady frame on every screen: a top bar (brand, search with Cmd+K, Approvals count, notifications, wallet, profile) and a left rail of fixed width and position. The content area has a fixed max width and the same page header pattern everywhere.
- Spaces: Home, Research, Marketing, Sales, Agents, Admin. Show only the spaces the company bought (Prove, Launch, agents) and the person may use. One space means no switcher.
- Switching spaces swaps only the rail's page list and the content, with no shift in the rail, top bar or content width. Use a short, calm transition that respects reduced motion.
- No rail list longer than 7 items. Regroup Sales into Floor, Pipeline, Inbox, Meetings, Sequences, Setup (Campaigns, Knowledge, Listening, Enrichment and Autopilot become Setup tabs). Regroup Admin into Team & roles, Connections, Compliance, Human review, Reports, Billing & wallet.
- Results (formerly Outcomes) and Approvals become company-wide and live on Home.

STEP 3: AGENTS
Design the Agents space and the agent patterns in the attached doc:
- Agents space: Overview, Marketplace, My agents, Autonomy & limits, Connections, Results.
- Each agent has a US first name per industry, editable by the super admin (start with Lawrence for the dental front desk; propose the others), always labelled "AI agent".
- Agent card, agent identity mark, activity feed with evidence links, Approvals, the autonomy dial with earned-autonomy suggestions, "Why did the agent do this?", Take over and hand-off, Undo, Pause (per agent and company-wide), the results scorecard, empty and blocked states.
- Agents as teammates inside departments: an agent lane on the Sales Floor, agent follow-ups in Marketing campaigns, "Send to agent" on Research results, agent hand-offs in My work.

STEP 4: THE HIRING FLOW
Design the six-step flow (choose a result, connect what it needs, set limits, teach it the business, baseline, go live with quick wins). One question per screen, progress always visible, everything optional can wait, and it can be resumed later. Show the connection steps for the Dental pack in full (phone via RingCentral or forwarding, practice system via NexHealth, email). Use the existing voice integration in Prove and Launch.

STEP 5: EVERY ROLE'S DAY
Design Home for each role so it answers: what happened, what needs me, how are we doing against the result.
- Super admin console: add Agent marketplace (publish and version packs), Specialists (assign, workload), and agent health, cost per result and margin on Overview.
- New Baaraku specialist console: Exceptions queue ranked by risk and waiting time, My clients, Scorecards; only assigned clients are visible.
- Owner, co-admin, research, marketing, sales manager, sales rep and front-desk Home screens as described in the attached doc.

STEP 6: QUALITY BAR FOR EVERY SCREEN
- One primary action per screen; verb-first labels; plain language a busy dental office manager understands.
- All five states designed: empty, loading, error, success, no permission.
- Status always shows a word, not only colour. Keyboard access, visible focus, AA contrast, works from 375px to 1440px.
- After each screen run make-interfaces-feel-better and ux-audit and fix what they find.

STEP 7: PROVE IT WORKS
Walk each role through the new design from sign-in to their main job (owner hires Lawrence; front desk approves a reschedule; sales rep picks up an agent hand-off; researcher sends a winning message to an agent; specialist resolves an exception; super admin publishes a pack). For each walk, count clicks and list any hesitation. Then run ux-validate against the personas and journeys from Step 1, fix every issue, and give me a handoff: screens, routes, roles, components, states and open questions.

Show me Step 1 first. Don't design until I approve.
```

*Follow docs/STANDARDS.md (built on the top-rated GitHub sources) and docs/DATA-PROTECTION.md alongside this doc. Where they are stricter, they win.*
