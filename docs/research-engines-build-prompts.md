# MiroFish Research Engines Build Prompts

2026-12-04 · Ajibola

Paste these into Claude Code inside the MiroFish repo, one at a time and in order. Each prompt ends with checks; don't start the next until they pass. The four engines plug into the platform already planned: super admin, company, CMO and sales.

| Model | Engine | Question it answers |
|---|---|---|
| Ad | TinyTroupe (Microsoft Research) | What should we say? |
| Idea | Concordia (Google DeepMind) | What should we build? |
| Reaction | MiroFish | What happens if we act? |
| Market | AgentSociety (Tsinghua University) | Where should we grow? |

## Prompt 1: Set up the four engines and check licenses

The engines run as separate services next to the MiroFish app, never mixed into its code. That keeps licenses clean and lets you swap an engine later.

| Engine | Repo | License | What it means for you |
|---|---|---|---|
| TinyTroupe | [microsoft/TinyTroupe](https://github.com/microsoft/TinyTroupe) | MIT | Free to use commercially; keep the license notice |
| Concordia | [google-deepmind/concordia](https://github.com/google-deepmind/concordia) | Apache 2.0 | Free to use commercially; keep notices, note changes |
| MiroFish | [666ghj/MiroFish](https://github.com/666ghj/MiroFish) | AGPL-3.0 | If you modify it and offer it as an online service, you must share your modified engine code with users |
| AgentSociety | [tsinghua-fib-lab/AgentSociety](https://github.com/tsinghua-fib-lab/AgentSociety) | Apache 2.0, except its `commercial` folder | Use the `agentsociety2` package; don't use the commercial folder without permission |

```
Read CLAUDE.md, docs/master-build-agent.md and docs/integration-rulebook.md.
Use superpowers:brainstorming, then superpowers:writing-plans. Show me the plan before writing code.

Set up the research engines as separate services:
1. Create /engines with one folder per engine: tinytroupe, concordia, mirofish, agentsociety.
2. Clone each repo into its folder at a pinned release or commit (record the commit hash):
   - https://github.com/microsoft/TinyTroupe
   - https://github.com/google-deepmind/concordia
   - https://github.com/666ghj/MiroFish
   - https://github.com/tsinghua-fib-lab/AgentSociety (use packages/agentsociety2 only)
3. Read each repo's LICENSE file and confirm: TinyTroupe MIT, Concordia Apache 2.0, MiroFish AGPL-3.0, AgentSociety Apache 2.0 except packages/agentsociety/commercial. Stop and tell me if anything differs.
4. Write docs/engine-licenses.md: license, obligations, pinned commit, and which files we changed.
5. Wrap each engine in its own small Python service (FastAPI) with its own Dockerfile and requirements. The MiroFish app talks to them only over HTTP, never by importing their code.
6. Keep any changes to the MiroFish engine inside /engines/mirofish and publish that folder publicly to meet AGPL. Never copy MiroFish engine code into the main app.
7. Each engine service reads its LLM key from environment variables (server-side only) and logs token usage per run.
8. Add docker-compose so all four start with one command, plus a /health endpoint on each.
9. Run each engine's own example or test to prove it works before wrapping it.
Report: what started, what failed, and the license summary.
```

I'm not a lawyer. Have one confirm the AGPL approach before launch.

## Prompts 2–5: One research contract, four engines

Every engine sits behind the same contract, so the app runs any experiment the same way: create, run, poll, get results.

**Prompt 2: The research contract (run first)**

```
Create the research module (src/modules/research) with one contract, ResearchEngine:
- createExperiment(tenantId, modelType, brief, audience, inputs) -> experimentId
- run(experimentId) -> runs as a background job, never in the request
- getStatus(experimentId) -> queued | building_personas | individual_evaluation | group_discussion | adversarial_review | interviews | synthesising | complete | failed, with percent
- getResults(experimentId) -> a standard ResearchResult
- cancel(experimentId)

Standard ResearchResult (same shape for all four models):
- verdict (one sentence) and confidence (low / medium / high, with reasons)
- scores per option or segment
- persona reactions: persona summary, first reaction, final position, quote, objections
- themes and objections ranked by frequency and severity
- segments: who responded best and worst
- recommendations: concrete changes, ranked by expected impact
- suggested real-world tests
- buyer profile for sales: industry, company size, location, job titles, signals (feeds Prompt 9)
- evidence: sources used, with links
- run metadata: engine, engine commit, LLM model, persona count, rounds, tokens, cost, duration

Add a mock engine that returns realistic fake results so the UI can be built and tested without real engines. Write tests that every engine adapter returns a valid ResearchResult.
```

**Prompt 3: Ad model → TinyTroupe**

```
Build the TinyTroupe adapter for the Ad model.
Inputs: 2 to 20 ads (images, video scripts, headlines, body copy, offers, CTAs), the audience, the goal (clicks, sign-ups, purchases), optional brand and competitor context.
Simulate, per persona: attention and scroll-stopping, emotional response, trust and credibility, purchase intent, objections and reasons to reject, memorability, differentiation from competitors. Personas judge each ad independently first, then discuss in small groups.
Output: ranked ads with strengths and weaknesses, segment differences, rewritten improved versions of the top ads, and a shortlist of 2 to 3 for real-world testing.
Limit: max 20 ads per experiment; show the cost estimate before running.
```

**Prompt 4: Idea model → Concordia**

```
Build the Concordia adapter for the Idea model.
Inputs: the idea, the problem it solves, proposed price and pricing model, target customer, alternatives and competitors, B2B or B2C.
Simulate: demand, purchase decisions, willingness to pay and price sensitivity (test at least 3 price points), adoption and resistance, switching costs, feature priorities, subscription vs one-time preference, retention and reasons to leave. For B2B, simulate the buying group (user, budget holder, decision maker) and their sign-off.
Output: viability assessment, recommended price and model, best target customers, adoption barriers, product changes, and scenarios to validate with real customers.
```

**Prompt 5: Reaction model → MiroFish, Market model → AgentSociety**

```
Build two adapters.

Reaction model (MiroFish engine service):
Inputs: the announcement or action (launch, price rise, PR campaign, crisis statement, policy), stakeholder groups (customers, employees, competitors, media, communities), seed documents.
Simulate how reactions spread between people over several rounds: sentiment over time, emerging narratives, influential voices, backlash risk, competitor responses.
Output: reactions by stakeholder group, top narratives, risk level, influential groups, and recommended messaging, with a timeline of how opinion shifts.

Market model (AgentSociety 2 service):
Inputs: 2 to 10 candidate markets (countries, states or cities), the product and price, target segment.
Simulate: population purchasing behaviour, affordability and income, cultural fit, technology readiness, distribution barriers, regulation, growth over time.
Output: markets ranked with reasons, entry strategy per market, priority segments, localisation needs and economic risks.
```

After each prompt: `Run the adapter end to end with one small real experiment and one mock. Show me the ResearchResult and the cost.`

## Prompt 6: Shared research layer

This is what makes MiroFish more than four open-source tools glued together. All four engines use the same personas, evidence and quality steps.

```
Build the shared research layer that every engine adapter uses before and after its simulation.

1. Evidence: before each run, gather external evidence for the brief (market data, academic research, competitor info) through the existing research-source API and Treg. Store each source with its link and date. Every claim in a result must trace to a source or be labelled as simulated opinion.
2. Persona builder: create evidence-backed synthetic personas from the audience definition plus the tenant's own data (CRM leads, won and lost deals, call outcome tags). Each persona has role, demographics, income, needs, habits, objections, and the evidence behind it. Personas are stored per tenant and reusable.
3. Focus group approval: show the CMO the proposed personas and group mix before the run; they can edit, remove or add before approving. Nothing runs without approval.
4. Run protocol, the same for every engine:
   a. Independent evaluation: each persona judges alone first, so early voices can't sway the rest
   b. Group discussion: multiple rounds
   c. Adversarial review: a critic agent challenges the leading conclusion and looks for weak evidence
   d. Individual interviews: follow-up questions to selected personas
   e. Synthesis into the ResearchResult
5. Cross-model validation: where two models overlap (e.g. Idea price vs Market affordability), compare their findings and flag conflicts.
6. Calibration store: save every prediction with an ID so real results can be compared later (Prompt 9).
7. Cost control: estimate tokens and cost before a run, show it to the user, charge credits through the credit ledger, and cap persona count and rounds per plan.
8. Tenant isolation: one tenant's data, personas and results are never used in another tenant's runs.
```

## Prompt 7: Role layers

Each role sees a different slice of research. The server enforces this, not just the screens.

| Role | Research access |
|---|---|
| Super admin | Engine health, versions, queue, cost per tenant, failure logs, enable/disable engines, set limits per plan. Never reads a client's experiment content unless the client grants support access |
| Business owner | Every experiment in their business, budgets and credits, who ran what |
| CMO | Create, approve personas, run, read and export experiments; approve ad copy; send buyer profiles to sales |
| Sales | Never sees experiments. Sees only what the CMO sends: buyer profiles, talking points, objections and how to answer them |

```
Build the research screens and permissions, following docs/redesign-spec.md and the existing MiroFish design.

Super admin:
- Engines page: status and health of each engine service, pinned version, queue length, average run time, failure rate, cost per run.
- Usage by tenant: experiments, tokens, cost, credits charged, margin.
- Plan limits: max experiments per month, max personas, max rounds, max ads per Ad test.
- Enable or disable an engine globally; failed runs alert the super admin.

Business owner:
- Research overview: experiments run, credits used, and the outcomes that turned into revenue.
- Assign the CMO role; set a monthly research budget.

CMO (research workspace):
- Model picker: Ad, Idea, Reaction, Market, with one plain question each (What should we say? What should we build? What happens if we act? Where should we grow?).
- New experiment wizard: brief, audience, inputs, persona review and approval, cost estimate, run.
- Live progress through each protocol stage.
- Results page (Prompt 8).
- Library of past experiments, searchable, with compare.

Sales:
- No research navigation at all.
- A Playbook panel on leads and lists: buyer profile, top objections and suggested answers, approved messaging, sourced from experiments the CMO shared.

Tests: each role is blocked from every research endpoint it shouldn't reach (403 on the server), and a CMO in one business can never see another business's experiments.
```

## Prompt 8: Results, reactions and desired outcome

Every experiment answers two things: what people think now, and what to change to get the result you want.

```
Build the experiment results page and the desired-outcome mode.

Results page (same layout for all four models):
1. Verdict first: one sentence plus confidence level and why.
2. Scoreboard: options or segments ranked, with scores.
3. Reactions: a grid of persona cards (who they are, first reaction, final position, a short quote). Filter by segment, sentiment or objection. Click a persona to read their full reasoning and interview.
4. How opinion moved: initial vs final positions after discussion (Reaction model: a timeline across rounds).
5. Objections and themes, ranked, with how many personas raised each.
6. Recommendations, ranked by expected impact.
7. Evidence: every source used, linked.
8. Next steps buttons: Run a follow-up, Set a desired outcome, Send buyer profile to sales, Approve ad copy (Ad model), Export PDF.
9. The simulation disclaimer (Prompt 10), always visible.

Desired-outcome mode:
- The CMO states a target, e.g. "60% purchase intent among Texas clinic owners", "Ad CTR above competitor", "backlash risk low", "price accepted by 50% of the buying group".
- The platform proposes concrete changes (message, offer, price, feature, audience, timing) most likely to reach it, then re-runs the simulation with each change.
- It loops for up to N rounds (set by plan), showing a table of each version vs the target.
- It stops when the target is reached or improvements flatten out, and explains what worked and what didn't.
- Every round costs credits; show the estimate and ask before each extra round.

Persona chat: let the CMO ask follow-up questions to any persona or the whole group after a run.
```

## Prompt 9: Link research to revenue

This closes the loop: test it, find the buyers, sell to them, learn from what happens, test again.

1. **Research → buyers.** The buyer profile from an experiment becomes a prospect search.
2. **Buyers → sales.** The CMO approves the list and playbook; sales gets real leads.
3. **Research → ads.** The winning ad goes live (Meta and Google, later phase).
4. **Sales and ads → learning.** Calls, emails, replies, deals and ad results flow back.
5. **Learning → research.** Real results recalibrate the next simulation.

```
Connect the research module to sales and the learning loop using events only (no module reads another's tables).

1. Research to prospects:
   - When the CMO clicks "Send buyer profile to sales", publish research.buyer_profile.approved with the profile (industry, size, location, titles, signals) and the experiment ID.
   - The integrations module turns it into a prospect search (TheirStack signals plus Apollo/Lusha contacts, cache-first, credits shown before reveal) and creates a draft lead list tagged with the experiment ID.
   - The CMO approves the list; the leads and the playbook (objections, answers, approved messaging) appear for sales.

2. Research to ads (stub now, full build with the Ad model later):
   - The approved winning ad is stored as a campaign draft linked to the experiment. Publishing to Meta and Google waits for that integration; the CMO must approve all copy.

3. Sales and ads to learning:
   - Every call, email, reply, meeting, outcome tag (Interested, Too expensive, Not now, Wrong fit) and deal stage change on a lead from that list publishes an event carrying the experiment ID.
   - Ad results (impressions, clicks, conversions) do the same once ads are live.
   - The learning module aggregates these per experiment: contact rate, positive reply rate, meetings, win rate, top real objections in customers' own words.

4. Learning to research (calibration):
   - Compare each prediction with what really happened (e.g. predicted top objection vs real top objection; predicted best segment vs real best segment; predicted winning ad vs real CTR).
   - Store an accuracy score per model, per tenant and per segment, and show it on the results page as "track record".
   - Feed real objections and phrases back into that tenant's personas so the next run is grounded in real customer language.
   - Never share one tenant's outcomes with another tenant.

5. Dashboards:
   - CMO: experiments → leads → meetings → deals → revenue, per experiment, plus prediction accuracy.
   - Owner: revenue influenced by research, credits spent, return.
   - Sales: only their leads and playbooks, no research data.

The CMO sees summarised sales insight (e.g. "60% said too expensive"), never individual calls or emails.
```

## Prompt 10: Simulation disclaimer

Show the disclaimer everywhere a result appears, and get it accepted before the first experiment. Have a lawyer review the wording and your terms of service before launch.

**Draft disclaimer wording:**

> **These results are simulations, not real customer research.** They are generated by AI models using synthetic personas and publicly available or user-provided data. They are estimates of how people might respond and can be wrong. Real-world results depend on many factors outside this simulation, including market conditions, timing, competition, execution and individual behaviour. Use these results to inform your decisions, not as a guarantee of any outcome. MiroFish does not guarantee any business, financial or other result, and you remain responsible for decisions you make based on them. Do not treat them as legal, financial, medical or professional advice.

**Short version** (results header): *AI simulation, not real customer data. Results are estimates and may differ from real outcomes.*

```
Add the simulation disclaimer:
1. First-run consent: before a business's first experiment, show the full disclaimer; the user must tick "I understand these are AI simulations" to continue. Store who accepted, when and which version.
2. Results page and every export (PDF, shared link): short version at the top, full version in the footer.
3. Persona cards and quotes: label "Simulated persona".
4. Buyer profiles and playbooks sent to sales: label "Based on AI simulation".
5. Desired-outcome mode: state that reaching a target in simulation doesn't guarantee it in reality.
6. Add the disclaimer and a limitation-of-liability clause to the Terms of Service page (placeholder text marked for legal review).
7. Version the disclaimer; if it changes, ask users to accept again.
```

I'm not a lawyer, so treat this as a draft for your lawyer, not final legal text. A disclaimer reduces risk but doesn't remove it entirely.

## Prompt 11: End-to-end correlation tests

This proves the whole loop works and every layer talks to the right layers, and only those.

```
Use superpowers:test-driven-development and Playwright. Write and run end-to-end tests for the full loop, using one test business ("Acme Bookkeeping") with a CMO and two sales reps, mock engines first, then real engines with small settings.

Scenario A, Idea to revenue:
1. Super admin creates Acme and sets plan limits.
2. Owner signs up, invites the CMO and two reps.
3. CMO runs an Idea experiment (Concordia): personas proposed, approved, run completes, ResearchResult is valid, disclaimer shown and consent stored.
4. CMO sets a desired outcome; at least one improvement round runs and is compared with the target.
5. CMO sends the buyer profile to sales; a draft lead list is created with the experiment ID; credits are charged once.
6. Reps see leads and the playbook, but no research screens (server returns 403 on research endpoints).
7. Reps log calls and emails with outcome tags; events carry the experiment ID.
8. The learning module shows per-experiment funnel numbers and a prediction-vs-reality comparison; the CMO sees summarised insight only.
9. A second Idea run uses the updated personas (real objections appear in persona context).

Scenario B, Ad: CMO tests 5 ads (TinyTroupe), approves the winner, campaign draft is linked to the experiment.
Scenario C, Reaction: a price-rise announcement (MiroFish) produces stakeholder reactions and a timeline.
Scenario D, Market: 3 markets compared (AgentSociety), ranked with reasons.

Security and isolation checks:
- A second business ("Beta Co") can never see Acme's experiments, personas, leads or calibration data, including through the AI assistant and exports.
- The super admin sees engine health and cost but not experiment content without granted support access.
- Engine services aren't reachable from the public internet, only from the app server.
- LLM keys never appear in the browser, logs or results.

Resilience checks:
- Kill one engine mid-run: the run fails gracefully, credits are refunded, the user sees a clear message, the super admin is alerted.
- Cost estimate vs actual cost within an agreed margin.

Produce docs/e2e-report.md: a pass/fail table per step with evidence. Fix every failure and re-run until all pass. Use superpowers:verification-before-completion before telling me it's done.
```

The engines confirm the loop works, not that the predictions are accurate. Accuracy only shows up after real campaigns run through the calibration in Prompt 9.

## Pre-test review: gaps found

Prompts 1–11 cover the engines, the admin and the company view. Six gaps remain before testing, mostly the marketing department and how visible the feedback loop is. Prompts 12–15 close them, and Prompt 14 adds scaling and cost control.

| Check | Covered by | Gap found | Fixed in |
|---|---|---|---|
| 1. All four models integrated and tested | Prompts 1–5, 11 | Reaction and Market have no real-world signal to check predictions against | Prompt 13 |
| 2. Embedded in super admin | Prompt 7 | No per-engine accuracy view across tenants; no way to roll back an engine version | Prompt 15 |
| 3. Companies see it accurately | Prompts 7–9 | The owner sees revenue but not clearly what the platform learned | Prompt 13 |
| 4. Informs the marketing department | Prompts 7–9 | Built around one CMO, not a department with a lead and team members | Prompt 12 |
| 5. Feedback loop from calls, ads and tests | Prompt 9 | Loop exists in the back end but has no dedicated screen; Ad results wait on the Meta/Google build | Prompt 13 |
| 6. Every role's journey tested together | Prompt 11 | Marketing team members and the learning screen aren't in the tests | Prompt 15 |

**One thing to say clearly in the product:** "the model learns" means MiroFish updates each company's personas, evidence and accuracy scores from real results. It doesn't retrain the underlying AI models. Say it that way in the UI so no one expects more than it does.

## Prompt 12: Marketing department role

Replace the single CMO role with a Marketing department: a lead who approves, plus team members who do the work.

| Role | Can do | Can't do |
|---|---|---|
| Marketing lead (CMO or head of marketing) | Everything in research; approve personas, ad copy, buyer profiles sent to sales, and extra desired-outcome rounds; set the department's credit budget; invite marketing members | See individual sales calls, emails or texts |
| Marketing member | Draft experiments, build personas, run within the budget, read results, draft ad copy and buyer profiles for approval | Approve anything that leaves marketing, change the budget, see sales activity |
| Sales | Leads and playbooks marketing has shared | See any research or marketing screens |

```
Read docs/master-build-agent.md and docs/redesign-spec.md. Replace the CMO role with a Marketing department:
1. Roles: marketing_lead and marketing_member, assigned by the business owner (owner can make several leads).
2. Approval workflow: anything leaving marketing (ad copy, buyer profiles to sales, campaign drafts, extra paid rounds) needs a marketing lead's approval. Members submit; leads approve, reject with a note, or edit and approve. Every decision is logged.
3. Department budget: monthly research credits set by the owner; members see what's left; runs that would exceed it need lead approval.
4. Marketing workspace navigation: Research, Experiments, Personas, Campaigns, Approvals, Learning, Playbooks shared with sales.
5. Notifications: members are told when work is approved or rejected; leads get an approvals inbox.
6. Summarised sales insight only: marketing sees aggregated outcomes ("60% said too expensive"), never individual calls, emails, texts or recordings.
7. Migrate any existing CMO users to marketing_lead.
8. Server-side permission checks and tests for every action in the table above, including a member trying to approve their own work (blocked).
```

## Prompt 13: Learning loop the company can see

Each model needs a real-world signal to check its predictions against, and a screen showing the company what was learned.

| Model | Prediction | Real-world signal that checks it |
|---|---|---|
| Ad (TinyTroupe) | Which ad wins, and with whom | Live ad results: impressions, CTR, conversions, cost per lead (Meta/Google); until then, reply rates on the same messages in sales emails |
| Idea (Concordia) | Demand, price, objections, best segment | Sales outcomes on the experiment's lead list: reply rate, meetings, win rate, real objections, price accepted |
| Reaction (MiroFish) | How stakeholders react after an announcement | Post-launch signals the marketing lead enters or connects: reply sentiment, support tickets, social mentions, sales call tags in the weeks after |
| Market (AgentSociety) | Which market performs best | Leads, meetings and deals by region after expansion, tagged to the market experiment |

```
Build the Learning area, visible to marketing leads, marketing members and the business owner.

1. Loop map: a simple visual for each experiment, Test → Buyers → Campaign/Sales → Results → Learned, showing which stages have data and which are waiting.
2. Prediction vs reality: for each experiment, a side-by-side of what the model predicted and what actually happened (top objection, best segment, winning ad, price accepted, best market), with a match/partial/miss label.
3. Track record: accuracy per model over time for this company, and confidence shown on new results based on it ("Idea model: 7 of 10 past predictions matched").
4. What we learned: plain-language changes the platform made, e.g. "Added 'too expensive for clinics under 10 staff' to your clinic-owner personas, from 34 sales calls". Each change links to its source data (aggregated, never individual calls for marketing).
5. Data feeding the loop: counts by source (calls, emails, replies, deals, ad results, manual post-launch entries) and when each last synced.
6. Manual signals: a form for the marketing lead to log post-launch observations for Reaction and Market experiments when no integration covers them.
7. Owner view: one summary card, experiments run, revenue influenced, prediction accuracy trend.
8. Super admin: accuracy per engine across all tenants (aggregated and anonymised), to spot an engine version that's getting worse.
9. Label everywhere: "MiroFish updates your company's personas and evidence from real results. It doesn't retrain the underlying AI models."
10. Privacy: all learning is per company; nothing crosses tenants except anonymised accuracy numbers for the super admin.

Tests: an outcome tag on a call shows up in the right experiment's Learning view within one sync cycle; marketing never sees the individual call; another company never sees any of it.
```

## Prompt 14: Scaling and cost control

The web app scales by itself on Vercel. The real cost and load sit in the simulation engines and AI calls, so they run through a queue with hard limits instead of growing without limit.

| Layer | Approach | Why |
|---|---|---|
| Web app | Vercel serverless, autoscaling | No load balancer to run; pay for what's used |
| Experiments | Job queue with a fixed worker pool | Many users at once wait a little longer instead of costs spiking |
| Engines | Containers that scale to zero when idle (e.g. Google Cloud Run), with a max-instance cap | No servers paid for while idle; a hard ceiling at busy times |
| Per company | Concurrent-run limits per plan | One company can't take all the capacity |
| AI calls | Cheaper model for persona reactions, stronger model for synthesis; batch API for non-urgent runs; prompt caching | Persona calls are most of the volume; batch runs cost about half |
| Database | Connection pooling, read replica when needed | Many users don't exhaust connections |

```
Read CLAUDE.md and docs/master-build-agent.md. Use superpowers:writing-plans and show me the plan first.

Make MiroFish scale safely and keep costs predictable:

1. Web app: keep it stateless on Vercel (no in-memory sessions or files); static assets on the CDN; cache read-heavy pages and API responses where data allows.
2. Queue and workers: all experiments, data pulls and AI jobs go through the job queue (e.g. BullMQ on Redis, or Inngest). A fixed worker pool per job type, with priorities: interactive jobs (a user waiting) before background jobs (scheduled refreshes, batch runs). Show users their place in the queue and an estimated start time.
3. Engine hosting: deploy each engine service as a container that scales to zero when idle (e.g. Google Cloud Run), with min instances 0 and a max-instance cap per engine set by the super admin. Engines are private, reachable only from the workers.
4. Fair use per company: concurrent-run limit and monthly experiment limit by plan; extra runs queue rather than fail.
5. AI cost:
   - Model tiering: a cheaper, fast model for individual persona reactions and discussion turns; a stronger model only for synthesis, adversarial review and the final report. Make the models configurable per engine in super admin.
   - Batch mode: non-urgent experiments (the user picks "results in a few hours") go through the provider's batch API at a lower price.
   - Prompt caching for repeated context (personas, evidence, brief) across rounds.
   - Reuse personas and evidence across runs for the same company instead of rebuilding.
   - Token budget per run; stop and warn if a run will exceed it.
6. Database: connection pooling (e.g. PgBouncer or the host's pooler), indexes for every tenant-scoped query, a read replica for dashboards when load requires it.
7. Data provider costs: cache-first lookups (already in the integration rules), batched enrichment, and per-company credit caps.
8. Cost visibility: record cost per experiment, per company and per engine; super admin dashboard shows margin per plan and alerts when cost per run rises above a threshold or a daily spend cap is hit.
9. Load test: simulate 50 companies starting experiments at the same time and 500 users browsing. Report queue wait times, cost per experiment, error rate and whether any limit was breached. Write docs/scaling-report.md.
```

The numbers in step 9 are a starting point. Raise them as real usage grows.

## Prompt 15: Final product review before testing

Run this last, after Prompts 1–14. It's a full product and engineering review, not a code check.

```
Act as the three-person team in docs/master-build-agent.md (product lead, UX lead, security and engineering lead). Use strategy-consultant:sense-check, audit-suite:full-audit (repo mode) and ux-superpowers:ux-validate.

Review the whole application end to end and write docs/pre-test-review.md with a pass / partial / fail for each item, the evidence, and the fix:

A. Models
- All four engines run through the research contract and return a valid ResearchResult.
- Each uses the shared research layer: evidence, approved personas, independent evaluation, discussion, adversarial review, interviews.
- Cost estimate shown and credits charged correctly; failed runs refunded.

B. Super admin
- Engine health, versions, rollback to the previous pinned version, queue, cost and margin per tenant, plan limits, anonymised accuracy per engine.
- No access to client experiment content without granted support access.

C. Company (owner)
- Research overview, department budget, revenue influenced, learning summary, role assignment for marketing and sales.

D. Marketing department
- Lead and member permissions, approvals inbox, budget enforcement, every model usable from the workspace, desired-outcome mode, disclaimer and consent.

E. Sales
- Receives approved buyer lists and playbooks; no research access; every call, email, reply, meeting and outcome tag carries the experiment ID.

F. Feedback loop
- For each of the four models, trace one example from prediction to real signal to Learning screen to updated personas to the next run. Show the trace.

G. Story and UX
- A new company can understand "test it, sell it, learn from it" from the screens alone. Walk through it as a first-time owner, marketing lead, marketing member and sales rep, and list every point of confusion.

H. Security and data
- Tenant isolation across research, personas, learning, exports and AI; engine services private; keys never exposed; AGPL obligations met for the MiroFish engine.

I. Gaps
- Scale and cost: run the Prompt 14 load test results and confirm cost per experiment stays within plan margins.
- List anything the product promises that isn't built, anything built that no screen explains, and the top 10 risks before testing.

Wait for my approval, then fix every fail and partial, and re-run Prompt 11's tests.
```

*Follow docs/STANDARDS.md (built on the top-rated GitHub sources) and docs/DATA-PROTECTION.md alongside this doc. Where they are stricter, they win.*
