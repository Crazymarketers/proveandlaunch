# admin

The super admin console's back end: businesses across the platform, plans and the price book, security alerts,
incidents, support access, platform settings and alerts sent outside the console.

## Public surface

Other modules import admin from `index.ts`: price book, alerts, audit labels and filters, pricing maths, research settings (including `writeResearchSettings`, moved out of `commands.ts`) and storage. The console's read models and commands are for console pages only: they read identity, billing, business and integrations, so a module importing them would close an import loop. Checked by `tests/architecture/module-front-doors.test.ts`.

| File | Purpose |
| --- | --- |
| `console.ts` | Read models for every console screen (businesses, totals, partners, audit rows, alerts, incidents). Re-exports `priceBook()` and `actionLabel()` for console pages only. |
| `price-book.ts` | `priceBook()`: the live unit price, plans and priced operations. Every paid feature in other modules reads prices from here. Imports no other module, so it can't tie admin into a loop (`tests/architecture/module-cycles.test.ts`). |
| `audit-labels.ts` | Readable names for audit action keys, shared by the console audit log and the owner's activity feed. No imports. |
| `commands.ts` | Every console command: permission check, one platform transaction, audit entry. The commands live in `commands/`, one file per feature (businesses, credits, resellers, owners, logins, pricing, partners, queues, routing, research, support access, security, audit export) with shared helpers in `commands/common.ts`; `commands.ts` re-exports them so pages keep one import path. |
| `audit-filter.ts` | Audit log filters: reading and writing them in the page address; `console.ts` `auditQuery`/`auditPage` apply them in the database (10 entries a page) for the screen and the CSV export |
| `research-settings.ts` | Platform-wide research settings (prepare fee, focus group caps per plan) |
| `notify.ts` | Sends new alerts and incidents to Slack and/or email once, without personal detail |
| `alerts.ts` | Opens an incident when a system part fails on its own (for example a provider breaker opening) |
| `storage.ts` | How much data each business holds (rows, size, stored files) for Console → Businesses, through `platform.tenant_storage()` (migration 0082, numbers only, platform only) |

## Tables (`admin` schema)

`plans`, `price_book`, `operation_prices`, `platform_settings`, `security_alerts`, `incidents`, `incident_updates`,
`support_access`. It also reads the shared `platform` schema (audit log, queues, failed jobs) for the console.

## Events

Publishes business lifecycle (`business.created/updated/suspended/reactivated/deleted/restored`), `plan.published`,
`plan.changed`, `credits.adjusted`, `integration.key_rotated`, `integration.status_changed`, `routing.changed`,
`security.alert_resolved`, `incident.updated/resolved`, `support_access.*`, `session.revoked_all`, `user.invited`,
`user.joined`, `user.role_changed`. Consumes none.

## Access

Everything here needs a platform permission (`platform.console`, `business.manage_all`, `plans.manage`,
`integrations.manage`, `audit.read_all`, `privacy.manage`, `platform.research`), all super admin only. This is the
only place provider names may be shown. Business data is visible only through approved, time-limited support access.

Tests: `platform/tests/admin/`.
