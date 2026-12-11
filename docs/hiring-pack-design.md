# Take2 Teardown and Build Plan for Prove and Launch Run

Dec 7, 2026 · @Ajibola

Take2 is a focused version of what Run is building. It's one industry (healthcare hiring), four agents that hand work to each other, and results the client can count. It maps straight onto the blueprint's Recruiting pack and onto Baaraku's own hiring, so we can build it first for ourselves and then sell it.

## What Take2 does

Take2 sells AI agents that source, screen and vet healthcare job candidates from start to finish, so recruiters spend their time on people instead of logistics ([take2.ai](https://www.take2.ai)). Customers are health systems, hospital networks, physician groups, home health, behavioral health, dental groups (DSOs) and other multi-site healthcare employers, including UCHealth, Temple University Hospital, ChenMed and Dental Care Alliance.

| Problem                       | How Take2 solves it                                                                                   |
|-------------------------------|-------------------------------------------------------------------------------------------------------|
| Phone tag with candidates     | An AI Interviewer runs phone screens 24/7, so candidates answer when it suits them                    |
| No screening after hours      | Same agent; one UCHealth manager is quoted saying 60% of screens happen outside business hours        |
| Manual scheduling             | An AI Scheduler books the next round and sends reminders                                              |
| Manual license checks         | An AI Verifier checks licenses and certifications against state databases and federal exclusion lists |
| Thin pipelines for hard roles | An AI Sourcer re-engages past applicants in the client's ATS and searches databases                   |
| Slow time to hire             | All four agents run in sequence with no waiting between steps                                         |

How they sell it:

- **3-month pilot** on a limited set of roles or facilities, live in 2–3 weeks.

- **Deep configuration:** questions, scoring, knockout rules, escalation, languages, voice and branding.

- **50+ ATS and HR integrations,** including Workday, iCIMS, UKG, Greenhouse and Lever.

- **Proof from customers:** 8 hours saved per recruiter per week, 12 days off time to hire, a 30% cut in recruiting budget.

Funding: a \$14M Series A in February 2026, led by Human Capital ([Axios](https://www.axios.com/pro/health-tech-deals/2026/02/11/take2-raises-14m-health-care-hiring-ai-agents)). Their own site banner says \$17M, so the figure is unclear.

## How their agents work together

The agents run as a relay. Each finishes one job, applies the client's rules, and passes the candidate to the next. The ATS is the shared record they all write to.

1.  **Sourcer** fills the pipeline from past applicants and databases.

2.  **Interviewer** calls the candidate, asks the configured questions, scores the answers and records the call.

3.  **Rules gate:** score thresholds (their example is "80 and above") plus knockout rules. Their RN example needs an active California license, an NRP certification, 2 years of labor and delivery experience, and night-shift availability.

4.  **Verifier** checks licenses and exclusion lists.

5.  **Scheduler** sends a booking link and reminders. Their example booked an interview about 17 minutes after the link went out.

6.  **ATS sync** writes every step back in real time.

**What's stated vs what I'm inferring.** The site describes the relay, the rules and the ATS sync. It doesn't explain the orchestration underneath. My reading is that it's mostly a deterministic pipeline: fixed steps, rules in code, and AI used for the conversation, scoring and summaries. That's an inference, not something they publish. It's also the right design for hiring decisions, because rules you can audit beat free-roaming agents.

Two things to note:

- **No human in the loop on screens.** They state it as a selling point. For Baaraku, I'd keep a human approval before anyone is rejected. Hiring AI faces growing bias rules (for example, New York City's audit rule for automated hiring tools), and the blueprint already says humans make employment decisions.

- **The voice AI always says it's an AI**, which matches our disclosure rule.

## Their tools and stack

Their security page names their vendors ([security.take2.ai](https://security.take2.ai)):

| Layer          | Vendor                   | Used for                                                          |
|----------------|--------------------------|-------------------------------------------------------------------|
| Cloud          | Amazon Web Services      | Hosting, storage, backups (US)                                    |
| Phone and text | Twilio                   | AI phone calls and texts                                          |
| AI models      | Anthropic                | Understanding answers, evaluating candidates, interview summaries |
| AI models      | OpenAI                   | AI-driven interviews, response analysis, summaries                |
| Compliance     | SOC 2, CCPA, TCPA listed | No HIPAA or ISO listed                                            |

What this tells us:

- **They rent the hard parts.** Phone, cloud and models are all bought. Their edge is the healthcare workflow, the rules, the ATS integrations and the hiring data they've collected.

- **They use two model providers**, probably one for the live conversation and one for evaluation and summaries. That avoids depending on a single vendor.

- **They don't name a voice engine.** With Twilio plus OpenAI, real-time speech is likely, but that's a guess.

- **ATS integrations are a moat.** 50+ connectors take years to build one by one. We'd get there faster through a unified ATS API.

## What we take for Run

We add a **Hiring pack** to Run (the blueprint's "Talent Operations Director") and make its four agents reusable skills, so every other pack can borrow them.

| Take2 agent | Our skill                                                                               | Also used by                                                                    |
|-------------|-----------------------------------------------------------------------------------------|---------------------------------------------------------------------------------|
| Sourcer     | Talent Sourcer (re-engage past applicants, search databases, TheirStack hiring signals) | Launch, which uses the same idea to find buyers                                 |
| Interviewer | Voice Screener (structured phone interview, scored, recorded, summarised)               | Any pack that qualifies people by phone: sales leads, tenants, patients' intake |
| Verifier    | Credential Checker (licenses, certifications, exclusion lists)                          | Medical, Dental, Home Services (contractor licenses), Insurance                 |
| Scheduler   | Scheduler (already in Run)                                                              | Every pack                                                                      |

**Where we'd be different:**

- **Results as a service, not a software fee.** We sell "qualified candidates booked for interview" and "days off time to fill", with a baseline and evidence, matching our client promise.

- **A human specialist behind the agents.** Baaraku already has recruiters and 200+ placements, so a named specialist handles edge cases and approves rejections.

- **Beyond healthcare.** Take2 is healthcare-only. Our Hiring pack serves dental practices, home-services shops, small businesses and Baaraku's own talent placement.

- **Built on our own hiring first.** Baaraku's Sales Closer and commission-rep hiring are the pilot. We prove it on ourselves before selling it.

## GitHub repos to use

The licenses below come from the blueprint's license map and common knowledge of each project. Prompt H1 tells Claude Code to read each repo's LICENSE file and stop if anything differs. Everything here allows commercial use.

| Job                          | Repo                         | License            | Why                                                                           |
|------------------------------|------------------------------|--------------------|-------------------------------------------------------------------------------|
| Agent orchestration          | LangGraph                    | MIT                | Durable, step-by-step flows with checkpoints; fits a relay with gates         |
| Real-time voice pipeline     | Pipecat, or LiveKit Agents   | BSD-2 / Apache 2.0 | Own the phone-interview loop once volume grows, instead of paying per minute  |
| Speech to text (self-hosted) | faster-whisper               | MIT                | Transcribe and re-score recorded screens cheaply                              |
| Low-cost voices              | Kokoro, CosyVoice            | Apache 2.0         | Routine reminder calls and voice notes                                        |
| Resume and document reading  | Docling                      | MIT                | Pull work history, licenses and certifications from CVs and PDFs              |
| Personal-data masking        | Microsoft Presidio           | MIT                | Mask candidate data before it goes to an outside model                        |
| Browser worker               | browser-use, Stagehand       | MIT                | State license-board lookups that have no API                                  |
| Scheduling                   | Cal.diy (from the blueprint) | MIT                | Self-hosted booking links                                                     |
| Memory                       | Mem0                         | Apache 2.0         | Remember each candidate's history across conversations                        |
| Tracing and evaluation       | Langfuse                     | MIT core           | See every call, score and decision; compare versions                          |
| Prompt and scoring tuning    | DSPy                         | MIT                | Improve interview prompts and scoring against labelled examples, behind tests |
| Bias testing                 | Fairlearn                    | MIT                | Check pass rates across groups before and after every scoring change          |
| Workflow glue                | Activepieces                 | MIT core           | No-code automations for clients' extra steps                                  |

**Avoid as core:** n8n and Dify (restrictive licenses), and AGPL tools like Skyvern or Firecrawl unless run separately and unmodified.

## Third-party providers to integrate

All of these go behind adapters, under the Integration Rulebook. Items marked (verify) need access, price and terms confirmed before build.

| Need                          | Provider                                                                   | Notes                                                                                                                                     |
|-------------------------------|----------------------------------------------------------------------------|-------------------------------------------------------------------------------------------------------------------------------------------|
| Voice engine (pilot)          | Retell, or Vapi                                                            | Managed real-time voice to start, as the blueprint recommends; move to Pipecat or LiveKit at volume                                       |
| Phone and text                | RingCentral (client's own), Telnyx (ours)                                  | Same rule as the rest of Run: client's phone first. Take2 uses Twilio; Telnyx is the low-cost option we already chose                     |
| AI models                     | Anthropic and OpenAI                                                       | Two providers, like Take2: one for live conversation, one for scoring and summaries. Signed data agreements where health data is involved |
| ATS (all at once)             | Merge or Kombo unified ATS API                                             | One integration reaches dozens of ATS products                                                                                            |
| ATS (direct, for depth)       | Greenhouse, Lever, Workable, Bullhorn; iCIMS and Workday later             | Direct APIs where a client needs real-time sync                                                                                           |
| Licenses: nurses              | Nursys (verify)                                                            | US nurse license lookups and alerts                                                                                                       |
| Licenses: clinicians          | NPPES NPI Registry                                                         | Free public API for provider identity                                                                                                     |
| Exclusion lists               | OIG LEIE and SAM.gov exclusions                                            | Free federal lists of banned providers and contractors                                                                                    |
| State boards without an API   | Browser worker                                                             | Allow-listed, every step recorded                                                                                                         |
| Full credentialing (optional) | Verifiable or Medallion (verify)                                           | Buy instead of build if clients need primary-source verification at scale                                                                 |
| Background checks (optional)  | Checkr (verify)                                                            | Only with candidate consent and FCRA steps                                                                                                |
| Sourcing signals              | TheirStack (connected), Apollo and Lusha                                   | Companies hiring for a role; contact data for passive candidates                                                                          |
| Email and calendar            | Gmail or Microsoft 365 via one email adapter; Google or Microsoft calendar | Invites, reminders, confirmations                                                                                                         |
| Resume intake                 | Client's ATS, careers page form, email                                     | Parsed with Docling                                                                                                                       |

## What we build ourselves

We own the parts that hold the know-how and the data, and rent the rest.

| We build                                                                                 | Why it's ours                                                                                                                                               |
|------------------------------------------------------------------------------------------|-------------------------------------------------------------------------------------------------------------------------------------------------------------|
| **Hiring relay** (Sourcer → Screener → Rules gate → Verifier → Scheduler → Human review) | The workflow is the product                                                                                                                                 |
| **Role templates**                                                                       | Questions, scoring rubric, knockout rules and must-have credentials per role (RN, dental assistant, HVAC tech, sales closer). This is the industry know-how |
| **Rules engine**                                                                         | Knockouts and thresholds written as code the client can read and approve, not hidden in prompts                                                             |
| **Scoring rubric and calibration**                                                       | Structured scoring per question with evidence quotes, adjusted against real hiring outcomes                                                                 |
| **Candidate record**                                                                     | One profile per candidate: calls, scores, credentials, messages, outcomes, shared across the client's roles                                                 |
| **Recruiter workspace** in the branded app                                               | Today's shortlist, approvals, call playback, "why this score", one-tap advance or reject                                                                    |
| **Results and billing**                                                                  | Baseline, outcomes (qualified candidates booked, days to fill, recruiter hours saved), evidence, bonus                                                      |
| **Bias and fairness checks**                                                             | Pass rates by group, adverse-impact alerts, audit export                                                                                                    |
| **Candidate experience**                                                                 | Branded texts and voice, AI disclosure, reschedule in one tap, status updates                                                                               |

We rent the phone network, the voice engine at first, the AI models, ATS connectors through a unified API, and credential data sources.

## How our agents work together

A **Talent Operations Director** (the department head) runs each open role as one flow. It turns the client's goal ("hire 4 dental assistants in 30 days") into daily targets and moves each candidate through these steps:

1.  **Source.** The Talent Sourcer pulls past applicants from the ATS, new applicants from the careers page and job boards, and passive candidates. It texts or emails an invite to a screen, with consent.

2.  **Screen.** The Voice Screener calls at a time the candidate picks, or takes their inbound call 24/7. It says it's an AI, asks the role template's questions, follows up on vague answers, and records the call.

3.  **Score.** A separate scoring step reads the transcript, scores each question against the rubric with quoted evidence, and writes a short summary. Screening and scoring are kept apart so the interviewer can't grade itself.

4.  **Gate.** The rules engine applies knockouts and thresholds as plain code, such as "active license required" or "score at least 75". Borderline candidates go to a human.

5.  **Verify.** The Credential Checker checks license status, expiry and exclusion lists, and attaches the proof.

6.  **Human review.** The client's recruiter or the Baaraku specialist sees a ranked shortlist with reasons. Advancing is one tap. **No candidate is rejected without a person approving it.**

7.  **Schedule.** The Scheduler sends booking links, books the interview with the hiring manager, and sends reminders.

8.  **Sync and report.** Every step writes back to the ATS and the candidate record. The client's Results page updates live.

The agents talk through events (candidate.sourced, screen.completed, candidate.scored, credential.verified, review.approved, interview.booked), never by reading each other's data. That's the same loose-coupling rule as the rest of Prove and Launch. If any step fails, such as an unreachable board website or a candidate who doesn't pick up, the flow retries, tries another channel, then hands the case to the specialist. Nothing is silently dropped.

## How the agents learn from data

Learning means improving questions, scoring and timing from real outcomes, under controls. No agent rewrites itself. Each change is proposed, tested, released to a small share first, and can be rolled back in one click, as the blueprint requires.

| Signal              | Where it comes from                                       | What it improves                                                    |
|---------------------|-----------------------------------------------------------|---------------------------------------------------------------------|
| Recruiter decisions | Advance or reject, edits to scores, reasons given         | Scoring rubric and thresholds: where the AI and recruiters disagree |
| Hiring outcomes     | Interviewed, offered, hired, no-show (from the ATS)       | Which questions and answers actually predict a hire                 |
| Retention           | Still employed at 90 days (from the ATS or HR system)     | Quality of hire, the strongest signal                               |
| Candidate behaviour | Answer rate by time and channel, drop-off points, ratings | When and how to contact, interview length                           |
| Credential results  | Pass, fail, expired                                       | Which knockouts to check earlier                                    |
| Specialist fixes    | Rule changes, notes on edge cases                         | New knockouts and follow-up questions                               |

**The learning loop:**

1.  Every screen, score, decision and outcome is logged with the role template version.

2.  Weekly, the system compares predictions with outcomes. Example: "candidates scoring 70–75 on this role were hired as often as 80+".

3.  It proposes changes to questions, rubric weights or thresholds, using DSPy against labelled examples.

4.  Each change must beat the current version on a fixed test set **and** pass the fairness check (no worse adverse impact across groups).

5.  It goes to 10% of new candidates first, with Langfuse tracking.

6.  If results hold, a person approves full rollout. If they drop, it rolls back.

**Data rules:** each client's candidate data stays theirs and is never used for another client. Cross-client learning uses only anonymised, aggregated patterns, and only with the client's permission in the contract. Candidate personal data is masked before going to outside models. Recordings and transcripts follow the retention period the client sets.

## Build prompts for Claude Code

Run these after Stages 0–5 in docs/agents-product-design.md, because they reuse the agent core, autonomy, connections and results engine. Save this doc as docs/hiring-pack-design.md first.

**H1: Plan and license check**

Read CLAUDE.md, docs/agents-product-design.md, docs/agentic-workforce-blueprint.md, docs/integration-rulebook.md and docs/hiring-pack-design.md. Use superpowers:brainstorming, then superpowers:writing-plans.  
Plan the Hiring pack for Run: the relay (source, screen, score, gate, verify, human review, schedule, sync), role templates, rules engine, candidate record, recruiter workspace and results. Read the LICENSE of every repo listed in docs/hiring-pack-design.md and stop if any differs from the table. Show me the plan before coding.

**H2: Role templates and rules engine**

Build role templates (questions, follow-ups, rubric with weights, knockout rules, required credentials, languages, voice and tone) with versioning. Rules engine: knockouts and thresholds as readable, client-approved code; borderline goes to human review. Seed templates: dental assistant, registered nurse, HVAC technician, sales closer. Tests for every rule.

**H3: Voice Screener and scoring**

Build the Voice Screener on the voice adapter (Retell or Vapi for the pilot, Pipecat later): inbound 24/7 and scheduled outbound with consent, AI disclosure at the start, template questions with follow-ups, recording and transcript. Build scoring as a separate step using a different model call: per-question score with quoted evidence, summary, confidence. Mask personal data with Presidio before outside models. Log everything to Langfuse.

**H4: Sourcer, Verifier, Scheduler, ATS**

Talent Sourcer: re-engage past ATS applicants, careers-page applicants, TheirStack signals, consented invites by text and email.  
Credential Checker: NPPES NPI, OIG LEIE, SAM.gov exclusions, Nursys (if access is confirmed), state boards via the browser worker; attach proof and expiry dates.  
Scheduler: booking links, hiring-manager calendars, reminders, reschedule.  
ATS: unified ATS adapter (Merge or Kombo) plus direct Greenhouse and Lever; two-way sync of candidates, stages, notes and recordings.

**H5: Recruiter workspace and human review**

In the branded app: today's shortlist ranked with reasons, call playback with "why this score", credential proof, one-tap advance, reject only with human approval and a reason, bulk actions, and the candidate timeline. The Baaraku specialist sees the same view for their assigned clients.

**H6: Results, learning and fairness**

Hiring results on the Results engine: baseline (time to fill, screens per week, recruiter hours, no-show rate), outcomes (qualified candidates booked, days to fill, hires retained at 90 days), evidence, bonus.  
Learning loop: weekly prediction-vs-outcome report; DSPy proposals for questions, rubric weights and thresholds; must beat the fixed test set and pass Fairlearn adverse-impact checks; 10% rollout; human approval; one-click rollback.  
Fairness: pass rates by group, alerts, audit export for clients who must run bias audits.

**H7: Pilot on Baaraku's own hiring**

Set up Baaraku as the first client of the Hiring pack: Sales Closer and commission sales-rep roles. Run the full relay with real applicants for two weeks in parallel with the current process, with human approval on every decision. Report: screens done, after-hours share, time from application to interview, recruiter hours saved, candidate rating, fairness check, and every failure.

Before going live with outside clients, have a lawyer review the AI hiring rules in each client's state, candidate consent for calls, texts and recordings, background-check rules, and the results-based contract.
