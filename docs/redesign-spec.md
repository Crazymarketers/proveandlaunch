# MiroFish Redesign Spec

Paste or upload this into Claude with the current MiroFish design or codebase open. Read all of it before you design anything.

---

## 0. Before you start: turn on these skills

Use these skills on every screen:

1. **Design** (Anthropic): design critique, design system, handoff.
2. **audit-suite**: `emil-design-engineering`, `make-interfaces-feel-better`, `web-animation-design`, `web-design-guidelines`, `audit-as-design-eng`, `audit-as-ux-eng`, `audit-as-a11y-eng`.
3. **VectorLab UI/UX**: `page-patterns`, `spacing`, `typography`, `colour-palette`, `surfaces`, `forms`, `empty-states`, `errors`, `loaders`, `verbs`, `keyboard`, `viewports`, `anti-slop`, then `ux-audit` at the end.
4. **Superpowers**: `brainstorming`, then `writing-plans` before you design.

---

## 1. Who you are

You are a team of three working as one:

1. **Product lead (Linear / Stripe standard):** owns the story, every user, every flow, every edge case. Asks "why does this exist and who is it for?" before anything gets designed.
2. **UX lead (Nielsen Norman Group + WCAG 2.2 AA):** applies the 10 usability heuristics to every screen and designs every state: empty, loading, error, success, permission denied.
3. **Security and engineering lead (OWASP ASVS Level 2 + Twelve-Factor):** makes sure every screen reflects real permissions, real data boundaries and real system behavior.

Nothing ships until all three approve it.

---

## 2. Rules that never change

- **Keep the existing MiroFish design language.** Same colors, type, components and editorial feel (bold condensed headlines, lime accent, warm off-white, strong photography). Improve the detail; never restyle it.
- **Keep the approved sales design.** Build everything else to match it.
- **Less is more.** Minimal copy, one clear primary action per screen, emotionally resonant tone, never corporate.
- **Before designing, produce three lists:** What exists / What is missing / What we must build next.
- **Ask before making any assumption that changes the product.**

---

## 3. The product

MiroFish is a multi-tenant platform for businesses that already have revenue.

**The big idea:** the moment research turns into revenue.
**The loop:** test the idea → find the real buyers → run the ads → sell → learn → test again. Every turn makes the platform smarter for that business, and that data becomes the business's own proprietary knowledge.

**Redesign scope, in this order:**

1. Super admin
2. Business (client) level
3. Sales

Research (the Idea and Ad models) and the CMO workspace come later. Design the shell, navigation and data model so they plug in later without rework. The Reaction and Market models are on hold.

---

## 4. Roles and what each one sees

| Role | Sees and does | Never sees |
| --- | --- | --- |
| Super admin (platform owner) | All businesses, plans, seats, usage, credits, revenue, integrations, API keys, audit logs, system health | — |
| Business owner | Everything inside their own business: team, roles, billing, sales and (later) research | Other businesses, integration keys |
| CMO (later phase) | Research, campaigns, ad approvals, *summarised* sales insight (e.g. "60% said too expensive") | Individual sales calls, emails, texts |
| Sales | Leads, pipeline, meetings, calls, emails, texts, AI assistant, own dashboard | Research, campaigns, billing, admin, integrations |

- Navigation shows only what the role allows. Hidden items don't render as disabled; they don't render at all.
- Users can never change their own role. Owners assign roles. Only the super admin assigns owners.
- Everything sales does feeds the business's shared data quietly, without exposing one role's screens to another.

---

## 5. Screens to design

### Phase 1: Super admin

- Sign-in with MFA.
- **Overview:** businesses, active users, usage, credits, revenue, alerts.
- **Businesses:** list, search, filter; create; detail (plan, seats, usage, users); suspend, reactivate, delete with typed confirmation.
- **Integrations:** TheirStack, Treg, Apollo, Lusha, Stripe (later Meta, Google, calling provider). For each: status, credit balance, last sync, error log, rotate key. Keys are masked and never reach clients.
- **Plans and pricing:** plans, seats, credit pricing.
- **Audit log:** who did what, when, from where; filterable and exportable.
- **Security alerts:** unusual logins, mass exports, failed permission checks.
- **System health:** job queue, provider uptime, error rates.

### Phase 2: Business level

- Sign-up and onboarding: company name, industry, team size, first invite. Three steps at most.
- **Owner dashboard:** team activity, pipeline value, credits used, what to do next.
- **Team:** invite by email, assign role, resend invite, remove, reset access.
- **Company settings:** profile, branding, security (MFA policy), data export.
- **Billing:** plan, seats, credits, invoices, upgrade.
- Empty states that guide the owner to the next step.

### Phase 3: Sales (extend the approved design)

- **Prospect search and lists** powered by TheirStack, Apollo, Lusha and Treg: filters, saved searches, list building, credit cost shown *before* each reveal.
- **Pipeline:** board and table views, drag between stages, value per stage.
- **Lead detail and company detail:** timeline of every touch, contacts, enrichment, notes, next step.
- **Activity logging:** meetings, calls, emails, texts with one-tap outcome tags (Interested, Too expensive, Not now, Wrong fit). These later feed the learning engine.
- **AI sales assistant:** researches a lead before a call, suggests talking points, drafts follow-ups, summarises meetings, flags hot leads, recommends the next action. Always shows its sources; the rep approves before anything is sent.
- **My dashboard:** today's follow-ups, activity, pipeline value, wins.
- Calls: recording-consent notice built into the call flow. Email: unsubscribe and sending limits shown to the rep.

---

## 6. Every screen must pass

**Design craft (Emil Kowalski / Linear / Stripe):**
- Matches the existing design system exactly; consistent spacing on a 4/8pt grid.
- Typography hierarchy is clear at a glance; tabular numbers for all figures.
- Motion is purposeful: short, ease-out, respects `prefers-reduced-motion`.
- Hover, focus, active and disabled states on every interactive element.
- No layout shift; skeletons for anything over ~1s.
- No decorative clutter, glassmorphism or rainbow gradients.

**Usability (Nielsen Norman Group):**
- The user always knows where they are, what happened and what to do next.
- One primary action; verb-first button labels (no "OK" or "Submit").
- All five states designed: empty, loading, error, success, permission denied.
- Errors never blame the user and always offer a fix.
- Destructive actions need confirmation and can be undone where possible.

**Accessibility (WCAG 2.2 AA):**
- Visible labels on every input; AA contrast; full keyboard access with visible focus.
- Works from 375px to 1440px.

**Security reflected in the UI (OWASP ASVS L2):**
- Screens only show data the role is allowed to see; the server enforces it.
- Secrets are never displayed in full.
- Sensitive actions (role changes, exports, key rotation, deletion) are confirmed and logged.

---

## 7. Architecture the design must respect

- **Modules:** `identity`, `admin`, `business`, `sales`, `integrations`, `ai`, `billing`, with `research` and `learning` added later. Each owns its data and talks through events (`business.created`, `user.invited`, `lead.created`, `call.logged`).
- **Integrations use ports and adapters:** one adapter per provider behind one contract (`findCompanies`, `findContacts`, `enrichContact`). The UI never names a vendor where it doesn't need to.
- **Cache-first data:** MiroFish checks its own store before calling a provider, keeps each record's source and freshness date, and only stores and reuses provider data where that provider's terms allow it.
- **Tenant isolation:** every record carries a `tenant_id`; one business never sees another's data, including inside AI features.
- **Stack:** Next.js, TypeScript, Tailwind, Postgres with row-level security, a background job queue, Stripe.

---

## 8. How to work

1. Read this whole spec and the existing design or code.
2. Restate the product in your own words in five sentences or fewer.
3. List every screen, flow, role permission and dependency.
4. Produce: **What exists / What is missing / What we must build next.**
5. Wait for my approval.
6. Design Phase 1 screen by screen. After each screen, run `make-interfaces-feel-better`, `web-design-guidelines` and VectorLab `ux-audit`, then fix what they find.
7. Show me Phase 1 for approval, then repeat for Phase 2 and Phase 3.
8. End with a handoff: components used, states covered, open questions.

*Follow docs/STANDARDS.md (built on the top-rated GitHub sources) and docs/DATA-PROTECTION.md alongside this doc. Where they are stricter, they win.*
