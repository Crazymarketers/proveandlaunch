# Prove and Launch: Toolkit and Docs Index

Everything we installed, connected and wrote for Prove and Launch (formerly MiroFish), Nov 30 to Dec 7, 2026. Put this file in `proveandlaunch/docs/`. Claude Code should read it before starting work.

---

## 1. Plugins and skills (installed in Claude)

| Plugin | Skills inside | What we use it for |
|---|---|---|
| **Superpowers** | brainstorming, writing-plans, executing-plans, subagent-driven-development, test-driven-development, systematic-debugging, verification-before-completion, requesting-code-review, receiving-code-review, using-git-worktrees, finishing-a-development-branch, dispatching-parallel-agents, writing-skills | How every build runs: plan first, test first, verify before calling anything done |
| **Playwright** (plugin + MCP) | browser_navigate, click, fill_form, snapshot, screenshot, network, console | Clicks through every role end to end; e2e tests |
| **Headroom** | headroom, peek | Reads very large files, logs and specs in parts |
| **Humanizer** | humanizer | Removes AI-sounding phrasing from copy |
| **Dataslayer marketing skills** | ds-brain, ds-channel-report, ds-paid-audit, ds-seo-weekly, ds-content-perf, ds-churn-signals, ds-report-pdf | Marketing data and reports (GA4, Search Console, Ads, Stripe) |
| **Audit suite** | full-audit, audit-as-frontend/backend/design/ux/a11y/perf/dx/structural/prod-readiness/repo-maintainer, **emil-design-engineering**, make-interfaces-feel-better, web-animation-design, web-design-guidelines, vercel-react-best-practices | 10-lens review of plans and the repo before release |
| **VectorLab UI/UX** | ux-audit, anti-slop, colour-palette, typography, spacing, motion, reduced-motion, transitions, forms, labels, errors, empty-states, loaders, keyboard, icon-buttons, surfaces, page-patterns, viewports, verbs, defaults, setup-ui-ux-skills | Interface quality rules; run `ux-audit` before finishing any screen |
| **UX Superpowers** | ux-discover, ux-validate, persona-builder, user-journey, jobs-to-be-done, telemetry-designer, insight-synthesizer, research-intake | UX discovery doc and ship-readiness checks |
| **Design** (Anthropic, added Dec 7) | design-critique, design-system, design-handoff, accessibility-review, ux-copy, user-research, research-synthesis | Design reviews, handoff specs, WCAG checks |
| **Strategy frameworks** | think, first-principles, jtbd, lean-startup, blue-ocean, porter, wardley, okr, pyramid-principle, systems-thinking and others (47 total) | Advanced thinking on product and go-to-market |
| **Strategy consultant** | engagement, hypothesis-tree, sense-check, synthesis, client-report | Full consulting-style analysis; sense-check is used in Prompt 15 |
| **Thinking partner** | thinking-partner | Challenges assumptions |
| **Brief interview** | brief-interview | Interviews you before writing a build brief |
| **Clarify** | clarify | Asks clarifying questions in rounds before work starts |
| Also available | brand-voice, sales, marketing, legal, finance | Sales and marketing workflows, legal review |

## 2. Libraries Claude Code installs in the repo (not Claude plugins)

| Item | Install | Use |
|---|---|---|
| Playwright | `npm i -D @playwright/test && npx playwright install` | e2e tests for every role |
| Pixelmatch | `npm i -D pixelmatch pngjs` | Visual regression: compares screenshots before and after a change |
| Storybook | `npx storybook@latest init` | Builds and reviews UI components on their own |
| OmniRoute | Not installed. Couldn't confirm the exact repo; check the GitHub link before adding | AI model router/gateway |
| "Taste" skill | Not found in the catalog | Covered by VectorLab anti-slop and emil-design-engineering |

## 3. Research engines (cloned from GitHub)

| Model | Engine | Repo | License |
|---|---|---|---|
| Ad: What should we say? | TinyTroupe | https://github.com/microsoft/TinyTroupe | MIT |
| Idea: What should we build? | Concordia | https://github.com/google-deepmind/concordia | Apache 2.0 |
| Reaction: What happens if we act? | MiroFish | https://github.com/666ghj/MiroFish | AGPL-3.0 (publish engine changes) |
| Market: Where should we grow? | AgentSociety | https://github.com/tsinghua-fib-lab/AgentSociety | Apache 2.0, except the `commercial` folder |

Each runs as its own service under `/engines`, called over HTTP only.

## 4. Connectors (in Claude) and integrations (in the app)

- **Connected in Claude:** Apollo, Lusha, TheirStack, Treg, Resend, Stripe, Calendly, Gmail, Google Drive, Google Sheets, Google Calendar, Microsoft 365, Figma, Zapier, Higgsfield, Granted
- **Built into the app:** Apollo, Lusha, TheirStack, Treg, Saleshandy, Telnyx, RingCentral, the existing voice engine, Google and Microsoft calendars, NexHealth, Stripe, Resend, Anthropic, OpenAI, Supabase, Vercel
- Key pages and env names are in `key-registry.csv`. Keys go in `.env.local` only, never in the sheet or git.

## 5. Docs (all go in `proveandlaunch/docs/`)

Files sent as .md:

| File | What it is |
|---|---|
| `AUTOPILOT.md` | Master autonomous build prompt. Start here |
| `key-registry.csv` | 17 providers, key page links, env names, status |
| `agents-product-design.md` | Agents product: departments, autonomy, results as a service, legal review |
| `agentic-workforce-blueprint.md` | Your Baaraku blueprint, converted |
| `MiroFish-Redesign-Spec.md` | UI redesign spec |
| `TOOLKIT.md` | This file |

Claude Docs. For each: open it, click **Export → Markdown**, and save it under the file name shown.

| Save as | Link |
|---|---|
| `build-plan.md` | https://claude.ai/artifact/HjhvfiuxKXE25iqovBEcLX |
| `design-brief.md` | https://claude.ai/artifact/PR6ik58HqBbFV7ERLsCgPZ |
| `master-build-agent.md` | https://claude.ai/artifact/BA8nmzHeMcaPrXHT3CKgDC |
| `integration-rulebook.md` | https://claude.ai/artifact/KLp3Uw8m83JCAjJEUjSGyF |
| `redesign-spec.md` | https://claude.ai/artifact/FroLj4FJ3KjseXCsSoa8Hr |
| `build-playbook.md` | https://claude.ai/artifact/RtJXYiMi6cVGFz76drwLY5 |
| `integration-scripts.md` | https://claude.ai/artifact/JFnKAPNuijshSTaNZGKzrt |
| `research-engines-build-prompts.md` | https://claude.ai/artifact/TJTC1K8tAMRmqyqGoox4H5 |
| `go-live-keys-checklist.md` | https://claude.ai/artifact/2HXAx8X1otfaapW4RoDfhu |
| `agents-product-design.md` (latest) | https://claude.ai/artifact/9YappWNYbCacAmb4qTjHHA |
| `hiring-pack.md` (Take2 teardown) | https://claude.ai/artifact/YPiV4BHRz8ToLaKxVQr3wy |
| `agents-interface-design.md` | https://claude.ai/artifact/HGuL52qdCgDueSLBtPnZzg |

Design canvas: MiroFish Enterprise. Role menus come from `SIDE_DATA` in `HQ.dc.html`.

## 6. Key decisions to remember

- Product name **Prove and Launch**; selling **results as a service**
- Loop: test → buyers → sell → learn
- Roles: super admin, owner, co-admin, marketing lead and members, sales
- Agents live inside Prove and Launch, each with a US first name per industry (Lawrence = dental front desk), always labelled as AI. US first, fees after testing, reuse the existing voice engine
- Design tokens: `--bg #F8F7F4`, `--ink #111111`, `--lime #D5F500`, `--syn #4B3FC4` (simulated), `--alert #B93A0B`; fonts Anton, Inter, JetBrains Mono
- Standards: OWASP ASVS L2, WCAG 2.2 AA, Twelve-Factor, tenant_id plus row-level security on every table
- Deploy to staging freely; production only when you say so
- Mobile app later: installable web app first, then Expo
