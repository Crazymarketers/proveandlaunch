# Simulation disclaimer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Every person who can run research accepts a versioned AI-simulation disclaimer before their first experiment; every
surface that shows simulated output carries a fixed label or notice; a public Terms page holds the placeholder legal text.

**Architecture:** New module `products/prove/disclaimer` (own schema `disclaimer`, insert-only acceptances, RLS). Wording and its
version live in `products/prove/disclaimer/text.ts`. Research's `createExperiment` and `run` call the exported
`assertCurrentConsent(q, tenantId, userId)` inside their own transaction. Shared React pieces in `components/research/`.

**Tech Stack:** Next.js 16 app router, TypeScript, Postgres RLS, vitest.

**Spec:** docs/superpowers/specs/2026-12-04-simulation-disclaimer-design.md

## Global Constraints
- Checkbox text exactly: "I understand these are AI simulations". Labels exactly: "Simulated persona", "Based on AI simulation".
- Consent per person per business; any version change means accept again.
- Terms wording marked "Placeholder: for legal review". No engine or provider names anywhere in business-facing text.
- Keep the existing design: only existing classes (`tag`, `panel`, `btn`, `small`, `tiny`, `eyebrow`).
- Migration `0034_disclaimer.sql`, built on PR 31's branch.

## Review Focus
- Stale page: the person accepts version N while the server is on N+1 → refused, page shows the new text.
- Box not ticked but form posted directly → refused on the server.
- Accepting twice (double click) → one row, both calls succeed.
- A salesperson or another business's member can't read or write acceptances (RLS + permission).
- `next` redirect after accepting can't leave the app (open redirect).

---

### Task 1: Wording, version and fingerprint
**Files:** Create `products/prove/disclaimer/text.ts`, `products/prove/disclaimer/render.ts`; Test `products/prove/tests/disclaimer/text.test.ts`
**Produces:** `DISCLAIMER` ({version, checkbox, short, full: string[], personaLabel, salesLabel, outcomeCaveat}), `TERMS` sections,
`fingerprint(): string` (sha256 hex of version+checkbox+short+full), `FINGERPRINTS: Record<number,string>`,
`disclaimerText(variant: "short"|"full")`, `disclaimerHtml(variant)`, `withDisclaimer(bodyHtml)`.
- [ ] Tests: fingerprint(current) === FINGERPRINTS[version]; exact checkbox/labels; html escapes and contains short at top, full at bottom; no engine names.
- [ ] Implement, run, commit.

### Task 2: Consent store and server rules
**Files:** Create `shared/db/migrations/0034_disclaimer.sql`, `products/prove/disclaimer/index.ts`; Modify `tests/db/rls.test.ts`,
`tests/helpers/fixtures.ts`, `tests/architecture/module-boundaries.test.ts` (add schema); Test `products/prove/tests/disclaimer/consent.test.ts`
**Produces:** `consentStatus(actor)`, `acceptDisclaimer(actor, meta, {version, understood})`, `assertCurrentConsent(q, tenantId, userId)`,
`ConsentRequired` error.
- [ ] Tests: accept stores user/tenant/version/fingerprint/ip/ua + audit row in same tx; refuses unticked; refuses stale version;
  idempotent; sales forbidden; other business can't see rows; super admin can read; app can't update/delete; insert for another user refused by RLS.
- [ ] Implement, run, commit.

### Task 3: Research refuses without consent
**Files:** Modify `products/prove/research/index.ts`, `products/prove/tests/research/experiments.test.ts`
- [ ] Tests: create and run refuse with field "consent" until accepted; bump version (test hook) → refused again; CMO needs own acceptance.
- [ ] Implement, run, commit.

### Task 4: Screens and components
**Files:** Create `components/research/Disclaimer.tsx`, `components/research/ConsentStep.tsx`, `app/app/research/consent/{page,actions}.ts(x)`,
`app/(auth)/terms/page.tsx`; Modify `proxy.ts` (public /terms), sign-up link; Test `products/prove/tests/disclaimer/components.test.ts`, `products/prove/tests/disclaimer/next-path.test.ts`
- [ ] Tests: safe `next` paths only; components render exact labels (renderToStaticMarkup); export guard (files named export/pdf/share under research import the disclaimer).
- [ ] Implement, typecheck, lint, run all tests, commit.
