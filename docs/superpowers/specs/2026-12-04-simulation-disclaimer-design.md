# Simulation disclaimer: design (draft for approval)

Date: 2026-12-04 · Thread: "Add the AI simulation disclaimer" · Repo: proveandlaunch

## Why
Research results come from AI simulations of buyers, not real people. Every place a business, marketer or salesperson
meets that output must say so, and before a business runs its first experiment someone with authority has to accept
that in writing, with a record we can show later (who, when, which wording).

## What gets built (Ajibola's seven points)
1. **First-run consent.** Before the first experiment, a full-screen step shows the full disclaimer with an
   unticked box "I understand these are AI simulations" and one button, "Accept and continue". Stored: person, business,
   disclaimer version, a fingerprint (SHA-256) of the exact text shown, time, IP and browser. Written to the audit log in
   the same transaction. Enforced on the server: `research.createExperiment` and `research.run` refuse without a current
   acceptance, so hiding the screen can't skip it.
2. **Results page and exports.** A `SimulationNotice` component (short version, top) and `SimulationFooter` (full
   version, bottom), plus plain-text and HTML versions of the same text for the PDF and shared-link renderers. The
   results page, PDF and shared link are being built in other threads; they drop these in. A test fails if any export
   renderer leaves them out once those renderers exist.
3. **Persona cards and quotes.** `SimulatedLabel kind="persona"`: a small tag reading "Simulated persona", using the
   existing Tag style.
4. **Buyer profiles and playbooks for sales.** `SimulatedLabel kind="sales"`: "Based on AI simulation". Wired into
   whatever sales screens already show research output (none yet on main), otherwise left for the playbooks thread.
5. **Desired-outcome mode.** `OutcomeCaveat` component and text: "Reaching a target in a simulation doesn't mean you'll
   reach it with real buyers." For the desired-outcome thread to drop in.
6. **Terms of Service page.** New public page `/terms` (in the existing auth-page style), with the full disclaimer and
   a limitation-of-liability clause, every section marked "Placeholder: for legal review". Linked from sign-up and the
   app footer.
7. **Versioning.** All wording lives in one file (`products/prove/disclaimer/text.ts`) with a version number. Raising the
   version means everyone sees the consent step again before their next experiment. A test fails if the wording changes
   without the version changing (it checks the fingerprint).

## Approaches considered
- **A. Small new `disclaimer` module (recommended).** Own table and row-level security; research asks it
  `hasCurrentConsent()` through an exported function. Labels and Terms don't depend on research, and it keeps the
  module boundary rule.
- **B. Inside the research module.** Fewer files, but Terms and sales labels would then lean on research, and it
  tangles with the unmerged research PR.
- **C. Wording stored in the database, edited from the super admin console.** Flexible, but legal wording editable
  at runtime is riskier and needs a console screen that isn't on the canvas.

## Data
`disclaimer.acceptances` (tenant_id, user_id, version, text_sha256, accepted_at, ip, user_agent). Insert-only for the
app (no update or delete), row-level security by business, salespeople can't read or write it. Super admin can read
it for support. Migration number 0034 (after research's 0033; renumbered at merge if another PR takes it).

## Not in scope
The results page, PDF/shared-link exports, persona cards, playbooks and desired-outcome mode themselves (other threads).
Real legal wording (placeholder, marked for review).

## Decided
- Consent is per person (Ajibola, 2026-12-04): every person who can run research (today owners and CMOs; the marketing
  lead and members once the Marketing department thread lands) accepts before their own first experiment in that
  business, and again after each wording change.
