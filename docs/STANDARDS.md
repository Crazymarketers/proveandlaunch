# STANDARDS: how every role builds Prove and Launch

Every role (QA tester, design guardian, UX insights, fixer, security officer, and the autopilot builder) follows this file. If a task conflicts with it, stop and ask the owner.

## 1. Engineering
- **Process.** Plan, then a failing test, then code, then review, then verify (Superpowers: writing-plans, test-driven-development, requesting-code-review, verification-before-completion). Nothing is "done" without evidence.
- **Architecture.** Twelve-Factor app. Modules talk through events and ports/adapters, never by reading each other's tables. Every external provider sits behind an adapter with a mock, a timeout, retries with backoff, and a circuit breaker.
- **Code.** TypeScript strict mode, no `any`. Lint and format on commit. Small functions, clear names. No dead code or commented-out blocks.
- **Tests.** Unit tests for logic, integration tests for every adapter and API route, Playwright for every role journey, pixelmatch for visual regression. 80%+ coverage on core modules. Every bug fix comes with a test that would have caught it.
- **Git.** One change per branch, Conventional Commits (`feat:`, `fix(F-012):`), CI must pass before merge, no direct commits to main.
- **Releases.** Staging first, every time. Production only with the owner's yes. Every deploy can be rolled back in one step. Database migrations are reversible.
- **Reliability.** Health checks, structured logs (no personal data in them), error tracking, uptime alerts. Targets: 99.9% uptime, p95 page load under 2.5s, p95 API response under 500ms.
- **Measure the team.** Track deploy frequency, lead time, change failure rate and time to restore (the DORA metrics) in a weekly report.

## 2. Security (detail in security-officer.md)
OWASP ASVS Level 2, the OWASP Top 10 (latest edition), the OWASP Top 10 for LLM applications for every AI agent, and NIST SSDF (SP 800-218) for the build process.

## 3. Data protection
Follow docs/DATA-PROTECTION.md.

## 4. Design and UX
WCAG 2.2 AA, NN/g's 10 heuristics, the design brief and tokens, and the VectorLab and audit-suite skills. design-guardian signs off on every UI change.

## 5. AI agents
- Every agent is labelled as AI to the people it talks to.
- Agents start at autonomy level 0 and earn higher levels from their track record. Anything that sends, spends, or deletes needs a policy check and, at low autonomy, human approval.
- Personal data is masked (Presidio) before it reaches a model, where the task allows.
- Every agent action goes to the evidence log: what, why, the input, the output, and who approved it.
- Prompts and tools are tested against prompt injection, both directly and through emails, web pages and documents the agent reads.

## 6. Documentation
Every feature updates its doc in `docs/`. Every decision that's hard to undo gets a short decision record in `docs/decisions/`. The README always says how to run, test and deploy.

## 7. Where these standards come from (top-rated GitHub sources)
Star counts are approximate, as of late 2026. Claude Code should clone the reference repos into `/reference` (read-only, never shipped) and check its work against them.

| Source | Stars | What we take from it | Used by |
|---|---|---|---|
| [obra/superpowers](https://github.com/obra/superpowers) | ~330k | Plan → test first → debug from root cause → verify before "done" | Every role |
| [goldbergyoni/nodebestpractices](https://github.com/goldbergyoni/nodebestpractices) | ~105k | Node/TypeScript structure, error handling, production practices | fixer, autopilot |
| [shanraisshan/claude-code-best-practice](https://github.com/shanraisshan/claude-code-best-practice) | ~57k | How to set up Claude Code subagents, commands and review loops | All role files |
| [wshobson/agents](https://github.com/wshobson/agents) | ~42k | Role-file format; security-auditor, test-automator and code-reviewer patterns | All role files |
| [OWASP/CheatSheetSeries](https://github.com/OWASP/CheatSheetSeries) | ~34k | Practical security guidance mapped to ASVS and the Top 10 | security-officer, fixer |
| [VoltAgent/awesome-claude-code-subagents](https://github.com/VoltAgent/awesome-claude-code-subagents) | ~25k | QA, UI designer, security and debugger subagent patterns to compare against | All role files |
| [goldbergyoni/javascript-testing-best-practices](https://github.com/goldbergyoni/javascript-testing-best-practices) | ~25k | 50+ testing rules: clear test names, realistic data, API and UI tests | qa-tester, fixer |
| [google/eng-practices](https://github.com/google/eng-practices) | ~21k | Google's code review standard (archived in 2025; still the reference) | fixer, design-guardian (reviews) |
| [anthropics/claude-code-security-review](https://github.com/anthropics/claude-code-security-review) | ~5k | GitHub Action that security-reviews every pull request | security-officer (in CI) |

Also built on standards bodies rather than GitHub repos: OWASP ASVS and Top 10, NIST SSDF, WCAG 2.2, and the laws listed in DATA-PROTECTION.md.
