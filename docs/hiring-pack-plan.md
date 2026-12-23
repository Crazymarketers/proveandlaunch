# Hiring pack plan (H1)

Date: 2026-12-08. Source: `docs/hiring-pack-design.md` (the Take2 teardown). Approved scope for now:
`docs/agents-docs-gap-list.md`, section C.

## What is built now (this change)

| Prompt | Built | Where |
| --- | --- | --- |
| H1 | This plan and the licence check below | `docs/hiring-pack-plan.md`, `docs/hiring-pack-design.md` |
| H2 | Versioned role templates, the rules engine (knockouts and thresholds as readable data checked by code), four starter roles, the candidate record | `products/run/hiring` (`spec.ts`, `rules.ts`, `seeds.ts`, `index.ts`), migration 0071 |
| H4, free sources only | Credential Checker: NPI registry, OIG exclusion list (LEIE), SAM.gov exclusions, plus a person's own recorded check for licences no live source covers yet | `platform/integrations` credentials contract and `adapters/credential-sources.ts` |
| H5, server side only | Human review: ranked shortlist, one decision per candidate, rejection only by a person with a reason | `products/run/hiring` `shortlist`, `decideApplication` |
| H6, fairness only | Pass rates by self-identified group, four-fifths alerts, audit CSV | `products/run/hiring/fairness.ts` |

## The relay, and where each step will live

1. **Source** (H4, later): Talent Sourcer in `products/run/agents` skills, reading ATS and careers-page applicants and TheirStack signals. Writes candidates through `hiring.addCandidate`. Event `candidate.sourced` (to add).
2. **Screen** (H3, later): Voice Screener on the voice-engine adapter (Stage 3). AI disclosure first. Records and transcribes.
3. **Score** (H3, later): a separate model call reads the transcript and writes 0–5 per question with quoted evidence into `hiring.recordScreen`. The screener never grades itself.
4. **Gate** (built): `rules.ts evaluate()`. Borderline and anything unclear go to a person.
5. **Verify** (built for free sources): `runCredentialChecks`. Nursys and state boards come with the browser worker (Stage 3).
6. **Human review** (built server side): `decideApplication`. Screens come with the interface build.
7. **Schedule** (later): the Scheduler consumes `hiring.review_decided` (advanced) and books with the hiring manager.
8. **Sync and report** (later): ATS adapter (Merge or Kombo, then Greenhouse and Lever) and Results engine (Stage 5).

## Rules that hold in the code and the database

- Run must be on and the person must be an owner (`hiring.manage`, `hiring.review`). RLS owners-only, plus the support gate.
- An approved template version never changes; edits make a new version, approved under a named person.
- No knockout, field or question about a protected characteristic (`spec.ts PROTECTED`).
- Nobody is rejected without a person and a reason of at least 10 characters (check constraint, trigger and command).
- A demo or failed credential check never counts as checked. A name-only exclusion match always goes to a person.
- Self-identification is collected from the candidate (form arrives with the candidate experience), stored with no app
  grants, and only ever counted per group. Groups under 5 are hidden.
- Erasure removes names, contacts, NPI, answers, checks and self-identification; anonymous outcomes stay for fairness.

## Licence check (every repo in the design doc's table)

The design doc asks to read each repo's LICENSE and stop if anything differs. This session can't open GitHub
repositories outside this project, so each licence was read from the package registry's licence metadata on
2026-12-08 (PyPI or npm) and compared with the Console → Integrations tools registry
(`platform/integrations/assistant-tools.ts`, checked 2026-12-07 from the repos themselves).

| Repo | Design doc says | Found | Matches |
| --- | --- | --- | --- |
| LangGraph | MIT | MIT (langgraph 1.2.25) | Yes |
| Pipecat | BSD-2 | BSD-2-Clause (pipecat-ai 1.18.0) | Yes |
| LiveKit Agents | Apache 2.0 | Apache-2.0 (livekit-agents 1.9.1) | Yes |
| faster-whisper | MIT | MIT (1.2.1) | Yes |
| Kokoro | Apache 2.0 | Apache-2.0 (kokoro 0.9.4) | Yes |
| CosyVoice | Apache 2.0 | Apache-2.0 (tools registry; not on PyPI). Check each model file's own licence | Yes |
| Docling | MIT | MIT (2.156.0) | Yes |
| Microsoft Presidio | MIT | MIT (presidio-analyzer 2.2.366) | Yes |
| browser-use | MIT | MIT (1.0.9) | Yes |
| Stagehand | MIT | MIT (@browserbasehq/stagehand 4.5.0) | Yes |
| Cal.diy | MIT | MIT, but its README says it isn't for production; skipped on 2026-12-07 | **Differs in fitness, not licence.** Use Google or Microsoft calendar booking (already built) instead |
| Mem0 | Apache 2.0 | Apache-2.0 (mem0ai 2.2.1) | Yes |
| Langfuse | MIT core | MIT (langfuse 5.3.0); the server's `/ee` folders need a paid key and are never used | Yes |
| DSPy | MIT | MIT (3.5.0) | Yes |
| Fairlearn | MIT | MIT (0.15.0) | Yes |
| Activepieces | MIT core | MIT core (tools registry); enterprise folders never used | Yes |

Nothing from this list is used in this change. Fairness maths is our own small code, not Fairlearn, so no service is
needed for it. A software-licensing lawyer should still review before go-live (blueprint open item 1).

## Owed before go-live

- Check each credential source's live answer against the parsers (written from public docs; the build sandbox can't reach
  npiregistry.cms.hhs.gov or open.gsa.gov). Then switch on `NPI_REGISTRY_ADAPTER`, `OIG_EXCLUSIONS_ADAPTER`,
  `SAM_EXCLUSIONS_ADAPTER` and paste a free api.data.gov key for SAM.gov on the console.
- The OIG file (about 15 MB) is downloaded at most once a day per server instance. At volume, move it to a stored copy
  refreshed monthly by a scheduled job.
- Nursys access (verify), state boards through the browser worker, Verifiable or Medallion, Checkr with FCRA steps.
- Lawyer review per client state: AI hiring rules (for example New York City's bias audit rule), consent for calls,
  texts and recordings, background-check rules, results-based contracts.
- Apply migration 0071 after 0066 → 0067 → 0068 → 0069 → 0070 (two-step sign-in, PR 71).
