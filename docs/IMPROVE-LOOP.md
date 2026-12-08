# IMPROVE-LOOP: the team that keeps improving Prove and Launch

Run this after AUTOPILOT.md has the app live on staging. Paste into Claude Code:

> Read docs/IMPROVE-LOOP.md and run one improvement cycle.

## Setup
1. Copy the five role files into `proveandlaunch/.claude/agents/`: qa-tester.md, fixer.md, design-guardian.md, ux-insights.md, security-officer.md.
2. Put this file, TOOLKIT.md, STANDARDS.md and DATA-PROTECTION.md in `proveandlaunch/docs/`. Every role follows STANDARDS.md.
3. Create `docs/findings.md` with this header:

| ID | Found by | Severity | Status | Area / role | Summary | Date |
|---|---|---|---|---|---|---|

Statuses: `needs-approval`, `approved`, `auto-fix`, `fixed-awaiting-retest`, `verified`, `blocked`, `cannot-reproduce`, `rejected`.

## Reference repos
Before the first cycle, clone the repos listed in STANDARDS.md section 7 into `/reference` (add it to .gitignore). Each role checks its work against them.

## The team

| Role | Job | Changes code? |
|---|---|---|
| qa-tester | Tests everything end to end and logs problems | No |
| design-guardian | Keeps the design on-brand, clear and accessible; reviews every UI fix | No |
| ux-insights | Learns from real behaviour (Microsoft Clarity and events) and logs friction | No |
| security-officer | Checks security and data protection; holds a veto on production | No |
| fixer | Fixes Minor items on its own, and Critical or Major items once you approve | Yes |

## One cycle
1. **qa-tester** runs the full test and logs findings.
2. **design-guardian** reviews every screen and logs design findings.
3. **ux-insights** (weekly) logs friction from real usage.
3b. **security-officer** reviews any change to auth, billing, data, integrations or agents, plus a full review weekly.
4. **Notify the owner** with one message: counts by severity, and the list waiting for approval.
5. **Owner approves.** In docs/findings.md, change `needs-approval` to `approved` or `rejected`. You can also just tell Claude Code "approve F-003, F-007" and it will update the file.
6. **fixer** fixes everything marked `auto-fix` and `approved`, with design-guardian reviewing UI changes, then deploys to staging.
7. **qa-tester** retests each `fixed-awaiting-retest` item and marks it `verified` or reopens it.
8. Repeat until nothing Critical or Major is open, then report.

## Rules
- Critical and Major items are never fixed without your approval. Minor items are fixed automatically.
- Billing, payments, auth, tenant isolation and data deletion always need approval. Security findings are never auto-fixed.
- Production needs the owner's yes and the security officer's go.
- Staging only. Production only when you say so.
- Every fix has a test, so the same bug can't come back.

## Running it on a schedule
Once you trust it, ask Claude for a scheduled task: QA and design nightly, UX insights weekly. You'll get the approval list each morning.
