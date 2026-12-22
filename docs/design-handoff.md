# Design handoff

The approved design is the canvas **ProveAndLaunch Enterprise** (https://claude.ai/artifact/Xt4fZfZUpzxZ5mMYAZ4p9D), page **"Role flows · super admin → business → sales"**. Build exactly what is on that page. Improve detail, never restyle.

The exact design CSS is in `docs/screens/design-css/` (`mf.css`, `sf.css`). The app's `styles/proveandlaunch.css` is a direct port of those files. Tailwind is only used for layout around them.

## Tokens

| Token | Value | Use |
|---|---|---|
| `--bg` | `#F8F7F4` | off-white page |
| `--ink` | `#111111` | text, sidebar, primary dark |
| `--lime` | `#D5F500` | accent, active nav, primary buttons |
| `--lime-ink` | `#4A5400` | text on lime tints |
| `--surface` | `#FFFFFF` | panels |
| `--muted` / `--faint` | `#5C5D55` / `#8A8B82` | secondary text (faint is for large text only) |
| `--line` / `--line2` | `#E4E2DB` / `#CFCCC2` | borders |
| `--tint` | `#EFEEE9` | hover, chips |
| `--alert` / `--alert-bg` | `#B93A0B` / `#FFF1EA` | errors, destructive |
| `--ok` / `--ok-bg` | `#2C6A2F` / `#EEF6E6` | success |

Type: **Anton** for display headlines (uppercase), **Inter** for UI (14px base), and **JetBrains Mono** for eyebrows, numbers and tags. The platform console (super admin) uses a near-black sidebar (`#0B0B0A`) with a 3px lime right border and a black top bar.

## Shared components (`components/ui/`)

| Component | Design class | Notes |
|---|---|---|
| `ConsoleShell` | `.app.pc`, `.side`, `.top`, `.main`, `.content` | Super admin sidebar, top bar, search and health pill. Sign out is in the sidebar footer. |
| `Button` | `.btn`, `.btn.lime`, `.btn.ghost`, `.btn.quiet`, `.btn.sm` | One lime primary per screen |
| `Tag` | `.tag`, `.tag.ok`, `.tag.alert`, `.tag.lime`, `.tag.ink` | |
| `Kpi`, `KpiRow` | `.kpis`, `.kpi` | |
| `Panel` | `.panel`, `.panel-h`, `.pad` | |
| `DataTable` | `.tbl-wrap`, `.tbl` | Scrolls inside its box at phone width |
| `EmptyState` | `.panel.empty` | Title, one line, and an optional action |
| `ErrorState` | design copy: "We couldn’t load …", "Nothing was lost…", **Try again** and **Copy error details** | |
| `LoadingState` | skeleton blocks | No spinner for under 100ms. Skeletons beyond 1s. |
| `PermissionDenied` | design copy: "Platform staff only / This console is for platform staff…" | |
| `ConfirmDialog` | design: title, description, **reason (saved in the audit log)**, **Type “X” to confirm**, Cancel / verb button | For destructive actions |
| `Toast` | `.toast` with **Undo** | |
| `Field` | `.field`, `.flabel`, `.input`, `.help` | Visible label on every input |
| `MarketingShell` (`components/marketing/`) | `.app.v3.pc`, `.side`, `.nav-group` | Business-side frame for Marketing (`/marketing`) and SMS (`/sms`). Every shell draws the same side menu (`components/menu/SideMenu.tsx`, next row). |
| `SideMenu` (`components/menu/`) | `.nav`, `.nav-sec`, `.nav-sub`, `.nav-fold`, `.nav-sub2`, `.nav-soon`, `.nav-n` | Five products (Prove, Launch, Run, Messaging, Voice) with a plain word under each, then the shared part. The open product lists what it can do; long ones fold into groups; what isn't built is marked Soon. The same menu on every screen (owner, 22 Dec 2026, decision 0006). |

## The five states

Every screen renders all five: **loading** (skeleton), **empty** (design copy, for example "Nothing needs you"), **error** (the ErrorState above), **success** (the normal view plus a toast after actions) and **permission denied** (PermissionDenied). The server decides permission. The UI only reflects that decision.

## Screens

Phase 1, super admin (`docs/screens/super-admin/`):

| # | Screen | Note |
|---|---|---|
| 1 | Sign in with MFA | `01-staffsignin.md` |
| 2 | Overview | `02-platform.md` |
| 3 | Overview → Revenue & margin | `03-revenue.md` |
| 4 | Businesses | `04-platcustomers.md` |
| 5 | Businesses → Business | `05-customer.md` |
| 6 | Businesses → Create a business | `06-newcompany.md` |
| 7 | Products & partners | `07-platproducts.md` |
| 8 | Plans & pricing | `08-plans.md` |
| 9 | Plans & pricing → Credit balances | `09-platcredits.md` |
| 10 | Integrations | `10-platintegrations.md` |
| 11 | Integrations → Integration | `11-partner.md` |
| 12 | Integrations → Keys & webhooks | `12-keys.md` |
| 13 | Provider routing | `13-platrouting.md` |
| 14 | Provider routing → Change routing | `14-routingedit.md` |
| 15 | Customer data oversight | `15-platoversight.md` |
| 16 | Customer data oversight → Support access | `16-access.md` |
| 17 | Security alerts | `17-platsecurity.md` |
| 18 | Security alerts → Security alert | `18-securityalert.md` |
| 19 | System health | `19-platmonitoring.md` |
| 20 | System health → Incident | `20-incident.md` |
| 21 | Audit log | `21-plataudit.md` |
| 22 | Audit log → Audit event | `22-auditevent.md` |

Phase 2 (business owner, 22 screens) and Phase 3 (sales, 16 screens) get their notes in `docs/screens/business/` and `docs/screens/sales/` when those phases start.

## Copy rules

- Plain, short and warm. Verb-first buttons ("Create business", "Rotate key"). Never "OK", "Submit" or "Proceed".
- Errors say what happened and how to fix it, and never blame the user.
- Provider names (Apollo, Lusha, TheirStack, Treg, RingCentral…) appear **only** in the super admin console.
- Mock data is fictional and labelled "demo" in the top bar until real integrations are live.
