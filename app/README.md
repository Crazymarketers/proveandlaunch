# app

Next.js App Router routes. Pages are thin: they check access on the server, call a module's read function and render a
view component. Server actions check access on the server and call a module command. No SQL lives here:
queries belong in a module function.

| Route | Who | Guard |
| --- | --- | --- |
| `/console/*` | Super admin | `requireActor("platform.console")` in the layout, plus each page's own platform permission |
| `/app/*` | Business owner | `ownerPage(permission)` (`app/app/owner.ts`): signed-in business member, then the page's permission |
| `/sales/*` | Owner and sales | `salesPage()` (`app/sales/page-guard.ts`): `sales.workspace` |
| `/marketing/*` | Owner and marketing | `marketingPage()` / `researchPage()` (`app/marketing/page-guard.ts`) |
| `(auth)/*` | Anyone | Sign-in, staff sign-in, sign-up, invitation, reset, first-run setup, opt-out, terms |
| `api/*` | Machines | Webhooks (verified signatures), OAuth start/callback, call recordings, the scheduled job runner |

Every page file starts with a header naming its route and the permission checked on the server. Each route segment has
`loading.tsx`, `error.tsx` and `not-found.tsx` where needed, and views render the empty, loading, error, success and
permission-denied states.

Conventions:

- `page.tsx` is a server component; interactive parts are `*View.tsx` or form components marked `"use client"`.
- `actions.ts` files are `"use server"`. Each action calls `requireActor()` or a page guard, then the module command,
  and returns the command's `{ ok, message }` or `{ ok: false, error, field }`.
- Provider names never appear outside `/console`.
