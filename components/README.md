# components

Shared React components in the existing design system (ink #111, lime #D5F500, off-white and greys; Anton, Inter and
JetBrains Mono). Keep the design exactly as drawn: see `docs/design-handoff.md` and `docs/screens/`.

| Folder | What |
| --- | --- |
| `ui/` | Design primitives: buttons, panels, KPI tiles, tags, tables, form fields, confirm dialog, toasts, the console shell and the page states (empty, loading, error, permission denied). Exported from `ui/index.ts`. |
| `business/` | The owner workspace shell, auth frame, drawers, one-time-password input, owner-only state, checkout return. |
| `menu/` | The side menus: `business-menu.ts` and `console-menu.ts` (the same five products, what each can do, and what is coming), `types.ts` (which entry is "you are here") and `SideMenu.tsx`, which every shell draws. Every entry has a `key` that never changes; something marked `soon` moves to `items` under the same key once it is built. |
| `sales/` | The sales shell, call dock, add-to-list, stage control, sequence start, playbook panel. |
| `marketing/` | The marketing workspace shell. |
| `research/` | Disclaimer and consent screens, simulated labels, auto-refresh, research permission-denied state. |
| `learning/` | The learning label and the owner's learning card. |
| `console/` | The create-login dialog and `useRun()` for console actions. |

Components never decide access. They only show what the server already decided.
