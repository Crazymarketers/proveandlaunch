# Integrations Module Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn the Apollo-only integration code into a general foundation: four contracts (data, outreach, calling, calendar), an adapter registry, per-tenant OAuth tokens, a per-provider webhook receiver, a normalised store and a lookup ledger, with a mock adapter for every contract.

**Architecture:** Everything stays inside `platform/integrations`. Other modules call one facade (`platform/integrations/index.ts`) that speaks only in contract types. The facade asks the registry which adapter serves the business's route, runs the call through the existing job runtime (retries, backoff, rate limit, timeout, breaker), falls back down the route and then to the store, and writes the call log and the lookup ledger. Provider names never leave the module except for the super admin console.

**Tech Stack:** Next.js 15 on Cloudflare Workers (OpenNext), TypeScript, Postgres with RLS (Supabase via Hyperdrive), zod, vitest. AES-256-GCM via `node:crypto` (already used by `shared/security/crypto.ts`).

**Spec:** Ajibola's request in the project thread (2026-12-03, the 10 numbered items), `CLAUDE.md`, `docs/master-build-agent.md` → Application rules (Rules 1–5), `docs/integration-rulebook.md` (sections 2, 4, 5, 6).

## What already exists (inventory, main @ 72754fd)

| Ask | Exists today | Gap this plan closes |
|---|---|---|
| 1. Contracts | `contract.ts` `ProspectAdapter` (findCompanies, findContacts, enrichContact) and `live-contract.ts` `LiveAdapter` (same + sync, with abort signal and units) | No enrichCompany, getSignals. No Outreach, Calling or Calendar contract |
| 2. Registry | `live.ts` hard-codes Apollo (FLAGS map, `liveAdapter()`); `routing.ts` parses route strings like "Apollo → Lusha" | No registry. Adding a provider means editing `live.ts`, `runtime.ts` LIMITS and `prospects.ts` |
| 3. Credentials | Platform keys: `integrations.vault_secrets` (AES-256-GCM, `VAULT_ENCRYPTION_KEY`), masked prefix + last4, rotate with 24 h overlap, super admin only, audited | No per-tenant OAuth tokens, no refresh handling |
| 4. Jobs | `runtime.ts`: `runProviderJob` (job row, timeout per attempt, retries with backoff and jitter, Retry-After, per-minute window), `enqueue`/`drain` with skip-locked and exponential re-queue; Cron → `/api/jobs/run` | Limits only for Apollo (hard-coded); no handlers for outreach/calling/calendar work |
| 5. Breaker | Per provider in `integrations.provider_state`; opens after 5 failures or a rejected key, half-open trial after cool-down, incident + Slack/email (PR #11; re-trip fix in open PR #16) | Fallback to stored data only for company search; fallback only knows the contact route |
| 6. Webhooks | Stripe only (`app/api/stripe/webhook`, signature + once-only claim) | No provider webhook endpoint, no shared verifier, no receipts table; events `call.completed` and `prospect.unsubscribed` don't exist (`email.replied` does) |
| 7. Data store | Search results cached per business (`integrations.query_cache`); `terms.ts` records what each provider allows; `sales.companies/contacts` keep source + retrieved (+ verified on contacts) | No normalised store owned by integrations; enrichContact never checks the store; no lastVerifiedAt on companies; no Company/Contact model validation |
| 8. Credit ledger | `integrations.provider_calls` logs every attempt with credits and cost; `billing.credit_ledger` holds the business's balance | No one-row-per-billable-lookup record of what was looked up, served from where, cost to us and credits charged |
| 9. Console screen | `/console/integrations` and `/console/integrations/[key]`: status, credit balance, last sync, recent errors, rotate key, pause/resume (= disable/enable), spend cap | Health of non-Apollo providers is mock-only. No visual changes needed |
| 10. Mocks | Demo prospect data (`mock-prospects.ts`), demo health (`mock.ts`) | No mock for enrichCompany, getSignals, outreach, calling or calendar; no mock webhook signer |

## Global Constraints

- Tenant isolation: every new tenant table has `tenant_id`, `enable` + `force row level security`, and a policy `app.is_platform() or tenant_id = app.current_tenant()`. All queries run in `withTenant()` / `withPlatform()` (`shared/db/tenant.ts`).
- Platform-only tables keep the existing `platform_only` policy.
- Provider names, keys, tokens and webhook secrets never appear in any type returned to a business or salesperson page, nor in events, logs, the call log or job payloads. Keys only ever shown masked (prefix + last4).
- Every module file starts with `import "server-only"` except pure type files.
- Every sensitive action (connect/disconnect a tenant account, token refresh failure, webhook secret set/rotated, provider pause) writes `shared/security/audit.ts` inside the same transaction.
- Modules never read another module's tables (`tests/architecture/module-boundaries.test.ts`). Integrations calls `platform/privacy` only through `recordOptOut` / `isOptedOut`.
- Data reuse follows `platform/integrations/terms.ts` only: `cacheAllowed=false` → nothing written; `shareAcrossBusinesses` is false for every provider, so every stored record is per business. Contact freshness 90 days (Rule 3).
- Clients are charged the same credits whether a record came from the store or a provider (Rule 3).
- Webhook timestamps older than 300 s are rejected. Webhook bodies over 1,000,000 bytes get 413.
- Token refresh happens when the access token expires within 300 s.
- New secret: `CONNECTIONS_ENCRYPTION_KEY` (32 bytes, base64), separate from `VAULT_ENCRYPTION_KEY` and `MFA_ENCRYPTION_KEY`. Listed in `.env.example`; the person adds it as a Worker secret.
- No visual change to any screen. No new screen (the tenant "connect your account" screen isn't on the canvas).
- New migration is `0018_integrations_foundation.sql` (open PRs #14–#16 add none).
- Base branch `main`. Don't edit the incident lines in `runtime.ts settle()` (PR #16 changes them); limit `runtime.ts` edits to `limitsFor`.

## Review Focus

1. **A token expires while two requests use it at once** → exactly one refresh call, both requests get the new token. Test in Task 3.
2. **A provider sends the same webhook twice, or a retry arrives after we already processed it** → one event published, second gets 200 "duplicate". Test in Task 6.
3. **A webhook arrives for a prospect we never pushed (or one since deleted)** → 200, receipt stored, nothing published, no error loop. Test in Task 6.
4. **Every provider in the route is down and the store has an old record** → the business gets the stored record marked with its real `lastVerifiedAt`, no charge for a failed live call. Test in Task 7.
5. **A person who unsubscribed in the outreach tool is pushed again** → `upsertProspect` refuses opted-out people before calling the provider. Test in Task 8.

---

## File structure

```
platform/integrations/
  index.ts                 NEW  the facade other modules import (data, outreach, calling, calendar, connections)
  ports/data.ts            NEW  DataProvider + Company/Contact/Signal types (re-exports contract.ts types)
  ports/outreach.ts        NEW  OutreachProvider
  ports/calling.ts         NEW  CallingProvider
  ports/calendar.ts        NEW  CalendarProvider
  ports/common.ts          NEW  CallOpts, Metered<T>, Unsupported error
  catalog.ts               NEW  the adapter registry (registerAdapter, resolve, listAdapters)
  models.ts                NEW  zod schemas that normalise untrusted provider data
  connections.ts           NEW  per-tenant OAuth tokens (store, read, refresh, disconnect)
  store.ts                 NEW  normalised Company/Contact store, cache-first reads
  ledger.ts                NEW  lookup ledger (one row per billable lookup)
  webhooks.ts              NEW  verify, de-duplicate, normalise, publish
  call.ts                  NEW  invoke(port, op, …): route → breaker/job → fallback → ledger
  adapters/mock-data.ts    NEW  (folds mock-prospects.ts + enrichCompany/getSignals)
  adapters/mock-outreach.ts, mock-calling.ts, mock-calendar.ts   NEW
  adapters/apollo.ts       MOD  implements DataProvider (adds enrichCompany; getSignals unsupported)
  live.ts                  MOD  reads adapters from catalog.ts instead of FLAGS
  runtime.ts               MOD  limitsFor() reads catalog
  prospects.ts             MOD  thin wrapper over call.ts (keeps its exported signatures)
app/api/webhooks/[provider]/route.ts              NEW  platform-level webhooks
app/api/webhooks/[provider]/[connection]/route.ts NEW  tenant-account webhooks
shared/events/contracts.ts MOD  call.completed, prospect.unsubscribed, integration.connection_expired
shared/security/crypto.ts  MOD  AAD support + connections key
shared/db/migrations/0018_integrations_foundation.sql NEW
platform/tests/integrations/{catalog,connections,jobs,breaker,webhooks,store,ledger,facade}.test.ts NEW
tests/architecture/integrations-boundary.test.ts NEW
```

---

### Task 1: Contracts (ports)

**Files:**
- Create: `platform/integrations/ports/{common,data,outreach,calling,calendar}.ts`
- Modify: `platform/integrations/live-contract.ts` (becomes `export type LiveAdapter = DataProvider` alias, kept for one release)
- Test: `platform/tests/integrations/catalog.test.ts` (type-level checks run in Task 2)

**Interfaces:**
- Produces:
  - `type CallOpts = { signal: AbortSignal; token?: string }` (token = tenant OAuth access token when the provider is client-owned)
  - `type Metered<T> = { value: T; units: number }` (units = provider's own credits used)
  - `class Unsupported extends Error { constructor(op: string) }`
  - `interface DataProvider { findCompanies(f: CompanyFilters, o): Promise<Metered<CompanyHit[]>>; findContacts(companyRef: string, o): Promise<Metered<ContactHit[]>>; enrichContact(ref: string, o): Promise<Metered<LiveEnriched|null>>; enrichCompany(ref: string, o): Promise<Metered<CompanyHit|null>>; getSignals(companyRef: string, o): Promise<Metered<Signal[]>>; sync(o): Promise<Sync> }`
  - `type Signal = { kind: SignalKind; text: string; when: string }`
  - `interface OutreachProvider { upsertProspect(p: ProspectInput, o): Promise<{ externalId: string }>; addToSequence(externalId: string, sequenceId: string, o): Promise<void>; pauseProspect(externalId: string, o): Promise<void>; getActivity(externalId: string, since: string, o): Promise<OutreachActivity[]> }`
  - `type ProspectInput = { email: string; firstName: string; lastName: string; company: string; title?: string }`; `type OutreachActivity = { at: string; kind: "sent"|"opened"|"replied"|"bounced"|"unsubscribed"; threadId?: string }`
  - `interface CallingProvider { startCall(p: { to: string; from: string; record: boolean }, o): Promise<{ callId: string }>; endCall(callId: string, o): Promise<void>; getRecording(callId: string, o): Promise<{ url: string; expiresAt: string } | null>; getTranscript(callId: string, o): Promise<{ text: string } | null>; sendText(p: { to: string; from: string; body: string }, o): Promise<{ messageId: string }> }`
  - `interface CalendarProvider { listAvailability(p: { from: string; to: string; durationMin: number }, o): Promise<{ start: string; end: string }[]>; createEvent(e: CalendarEventInput, o): Promise<{ eventId: string }>; updateEvent(eventId: string, e: Partial<CalendarEventInput>, o): Promise<void> }`
  - `type CalendarEventInput = { title: string; start: string; end: string; attendees: string[]; description?: string }`
  - `type Port = "data" | "outreach" | "calling" | "calendar"`; `type OpsOf<P extends Port>` = method-name union of that port

- [ ] **Step 1:** Write the type files above. Existing `CompanyFilters`, `CompanyHit`, `ContactHit`, `SignalKind` stay in `contract.ts`; `ports/data.ts` re-exports them.
- [ ] **Step 2:** Run `npx tsc --noEmit`. Expected: no errors (Apollo adapter still satisfies `LiveAdapter` alias only after Task 2, so keep the alias pointing at the old shape until then).
- [ ] **Step 3:** Commit `feat(integrations): contracts for data, outreach, calling and calendar`.

### Task 2: Adapter registry, Apollo and mocks behind it

**Files:**
- Create: `platform/integrations/catalog.ts`, `adapters/mock-data.ts`, `adapters/mock-outreach.ts`, `adapters/mock-calling.ts`, `adapters/mock-calendar.ts`
- Modify: `adapters/apollo.ts` (add `enrichCompany` via Apollo organization enrich, `getSignals` throws `Unsupported`), `live.ts` (FLAGS/`liveAdapter` read from catalog), `runtime.ts` (`limitsFor` reads catalog, nothing else), delete `adapters/mock-prospects.ts` after moving it into `mock-data.ts`
- Test: `platform/tests/integrations/catalog.test.ts`, `tests/architecture/integrations-boundary.test.ts`

**Interfaces:**
- Consumes: Task 1 ports.
- Produces:
  - `type AdapterDef = { key: string; version: string; flag: string | null; ownership: "platform" | "tenant"; ports: { data?: (d: Deps) => DataProvider; outreach?: (d: Deps) => OutreachProvider; calling?: (d: Deps) => CallingProvider; calendar?: (d: Deps) => CalendarProvider }; unsupported?: string[]; limits: Limits; creditCents: number; webhook?: WebhookSpec }`
  - `type Deps = { apiKey: () => Promise<string>; http?: Http }`
  - `registerAdapter(def: AdapterDef): void` (throws on duplicate key)
  - `resolve<P extends Port>(port: P, key: string): PortImpl<P> | null` → live adapter if `flag` env is `"live"` (platform-owned) or the tenant has a connection (tenant-owned), else null
  - `mockFor<P extends Port>(port: P): PortImpl<P>`
  - `supports(key: string, port: Port, op: string): boolean`
  - `listAdapters(): AdapterDef[]`
  - Registered at load: `Apollo` (data, platform, flag `APOLLO_ADAPTER`, limits = today's Apollo values), `mock` for each port.

- [ ] **Step 1: Write the failing tests**
  - `it("every registered adapter implements every method of the ports it declares")`: for each def and port, instantiate with dummy deps and assert each `OpsOf<P>` is a function.
  - `it("refuses two adapters with the same key")`: `expect(() => registerAdapter({...apollo})).toThrow()`.
  - `it("serves the mock when a provider's flag is off, and the live adapter when it is live")`: `APOLLO_ADAPTER=off` → `resolve("data","Apollo")` is null; `=live` → not null.
  - `it("skips an operation an adapter marks unsupported")`: `supports("Apollo","data","getSignals") === false`.
  - `it("reads limits from the registry")`: `limitsFor("Apollo").perMinute === 150`; unknown key → 60.
  - Architecture: `it("no file outside platform/integrations imports an adapter, catalog, connections or runtime file")` (grep imports under `app/`, `modules/*` except integrations; only `@/platform/integrations` (index) and the existing `prospects`, `registry`, `routing`, `live` exports the console uses are allowed).
  - Existing `platform/tests/integrations/apollo.test.ts` and `prospects.test.ts` must still pass unchanged.
- [ ] **Step 2:** `npx vitest run platform/tests/integrations/catalog.test.ts tests/architecture/integrations-boundary.test.ts` → FAIL (catalog missing).
- [ ] **Step 3:** Implement `catalog.ts`; move Apollo limits from `runtime.ts LIMITS` to its def; make mocks deterministic and fictional (`.example` domains, 555 numbers), each returning `units: 0`.
- [ ] **Step 4:** Run the two new files plus `platform/tests/integrations` → PASS.
- [ ] **Step 5:** Commit `feat(integrations): adapter registry with Apollo and a mock per contract`.

### Task 3: Per-tenant OAuth tokens (tests first)

**Files:**
- Create: `platform/integrations/connections.ts`, `shared/db/migrations/0018_integrations_foundation.sql` (first part)
- Modify: `shared/security/crypto.ts` (add `aad?: string` to `encryptSecret`/`decryptSecret`; `encryptConnection(plain, aad)`, `decryptConnection(enc, aad)` using `CONNECTIONS_ENCRYPTION_KEY`), `.env.example`, `tests/helpers/env.ts`, `shared/events/contracts.ts`
- Test: `platform/tests/integrations/connections.test.ts`

**Migration (part 1):**
```sql
create table integrations.tenant_connections (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  provider_key text not null,
  account_label text not null check (length(account_label) <= 120),
  access_ct text not null, refresh_ct text, expires_at timestamptz,
  scopes text[] not null default '{}',
  webhook_token_hash text unique,          -- sha256 of the opaque id in the tenant's webhook URL
  webhook_secret_ct text,
  status text not null default 'active' check (status in ('active','needs_reconnect','disconnected')),
  created_by uuid not null, created_at timestamptz not null default now(), refreshed_at timestamptz,
  unique (tenant_id, provider_key)
);
-- RLS: tenant_isolation policy (see Global Constraints). grant select, insert, update, delete to proveandlaunch_app.
```
AAD for every ciphertext = `${tenant_id}:${provider_key}:${column}` so a ciphertext copied into another business's row will not decrypt.

**Interfaces:**
- Produces:
  - `type ConnectionSummary = { id: string; providerKey: string; accountLabel: string; status: "active"|"needs_reconnect"|"disconnected"; expiresAt: Date | null; scopes: string[] }` (no token fields, ever)
  - `saveConnection(q, actor, input: { providerKey: string; accountLabel: string; accessToken: string; refreshToken?: string; expiresAt?: Date; scopes: string[] }): Promise<ConnectionSummary>` — `assertCan(actor, "integrations.connect")` (owner only); audit `integration.connected`
  - `listConnections(q): Promise<ConnectionSummary[]>`
  - `disconnect(q, actor, providerKey): Promise<void>` — wipes ciphertext, status `disconnected`, audit
  - `accessToken(q, providerKey): Promise<string>` — server-only; refreshes via the adapter's `refresh(refreshToken)` when `expires_at < now() + 300 s`, under `select … for update` so concurrent callers refresh once; on refresh failure sets `needs_reconnect`, audits, publishes `integration.connection_expired { providerKey }` and throws `ProviderError("auth")`
  - `AdapterDef.oauth?: { refresh(refreshToken: string, signal: AbortSignal): Promise<{ accessToken: string; refreshToken?: string; expiresAt: Date }> }` (added to Task 2's type)
  - Event: `"integration.connection_expired": { providerKey: string }`
  - Permission: add `"integrations.connect"` to `platform/identity/permissions.ts` for role `owner` only (test in `platform/tests/identity/permissions.test.ts`)

- [ ] **Step 1: Write the failing tests**
  - `it("keeps one business's tokens out of another's reach")`: save for tenant A; under `withTenant(B)` `listConnections` is empty and a raw `select count(*) from integrations.tenant_connections` returns 0.
  - `it("won't decrypt a token copied into another business's row")`: as platform, copy A's `access_ct` into B's row; `accessToken` under B throws.
  - `it("stores tokens only encrypted")`: raw row's `access_ct` doesn't contain the plaintext and starts with `v1.`.
  - `it("never returns a token in anything a page can receive")`: keys of every `ConnectionSummary` ⊆ the type's fields; JSON of `listConnections` doesn't contain the token.
  - `it("refreshes a token about to expire, once, even when two requests ask at the same time")`: expires in 60 s; `Promise.all([accessToken, accessToken])`; mock `refresh` called once; both get the new token.
  - `it("marks the account for reconnect, audits and tells the console when refresh fails")`: refresh throws → status `needs_reconnect`, one audit row, one `integration.connection_expired` in the outbox, call throws `ProviderError` kind `auth`.
  - `it("lets only an owner connect or disconnect an account")`: sales and CMO get `PermissionDenied`.
  - `it("connections module is server-only")`: file's first line is `import "server-only"`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement as above.
- [ ] **Step 4:** Run the file + `tests/security/crypto.test.ts` + `platform/tests/identity/permissions.test.ts` → PASS.
- [ ] **Step 5:** Commit `feat(integrations): encrypted per-business OAuth tokens with refresh`.

### Task 4: Jobs: every operation through the runtime, per-provider limits

**Files:**
- Create: `platform/integrations/call.ts` (first part)
- Test: `platform/tests/integrations/jobs.test.ts`

**Interfaces:**
- Consumes: `runProviderJob`, `enqueue`, `drain`, `setRuntimeClock` (runtime.ts), `resolve`, `supports`, `limitsFor` (Task 2), `accessToken` (Task 3).
- Produces:
  - `invoke<P extends Port, O extends OpsOf<P>>(q: Queryable, port: P, op: O, args: Args<P,O>, opts?: { fallback?: () => Promise<Result<P,O> | null>; credits?: (r) => number }): Promise<{ value: Result<P,O>; providerKey: string; servedFrom: "provider" | "store" | "mock" }>` — reads the business's route for the port, tries each provider that `supports` the op via `runProviderJob` (passes `token` from `accessToken` for tenant-owned adapters), then `opts.fallback`, else throws `ProviderUnavailable(op)`
  - `queueWork(q, j: { port: Port; op: string; providerKey: string; payload: Record<string, unknown> }): Promise<void>` — for work nobody waits on (activity sync, recording fetch); handled by `drain` handler `"port-op"`
  - Route for new ports: `routing.ts` gets capabilities `out` (Outreach) and `cal` (Calendar); `voice` already exists. Default route for all three is `mock` until a real adapter is registered. (Console labels: `["Email sequences","Sequences"]`, `["Calendars","Calendar"]`.) The routing screen shows them in the same table style.

- [ ] **Step 1: Write the failing tests**
  - `it("runs every operation as a job with its provider's limits")`: register a test adapter with `perMinute: 2`; three calls → third throws `rate_limited`; `integrations.jobs` has three rows.
  - `it("backs off exponentially between retries and stays inside the time budget")`: adapter fails `server` twice then succeeds; recorded sleeps are `[250±100, 500±100]`.
  - `it("aborts a call that runs past its timeout")`: adapter waits on the signal; with `timeoutMs: 50` the signal is aborted and the result is `timeout`.
  - `it("passes the business's own token to a tenant-owned adapter, never another business's")`: two tenants with different tokens; adapter records `o.token`; each call sees its own.
  - `it("queues work nobody waits on and retries it later")`: `queueWork` then `drain` with a failing handler → job back to `queued` with later `run_after`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run file + `platform/tests/integrations` → PASS.
- [ ] **Step 5:** Commit `feat(integrations): one call path for every contract through the job runtime`.

### Task 5: Circuit breaker per provider with fallback

**Files:**
- Modify: `platform/integrations/call.ts`
- Test: `platform/tests/integrations/breaker.test.ts`

The breaker itself stays in `runtime.ts` (`admit`/`settle`, unchanged). This task proves it works for any registered provider and wires fallback.

- [ ] **Step 1: Write the failing tests** (two test adapters `A` and `B` on route `A → B`, `breakerAfter: 3`, `coolDownMs: 1000`, fake clock)
  - `it("pauses a provider after repeated failures and stops calling it")`: A fails 3 times → `provider_state.breaker = 'open'`; 4th invoke never reaches A (call counter unchanged).
  - `it("falls back to the next provider while one is paused")`: after A opens, invoke returns B's answer with `providerKey === "B"`.
  - `it("falls back to stored data when every provider is down")`: both open; `fallback` returns a stored row → `servedFrom === "store"`.
  - `it("alerts the super admin once per trip")`: one open incident for A after the trip; Slack delivery covered by existing `platform/tests/admin/notify.test.ts`.
  - `it("tries one call after the cool-down and closes on success")`: advance clock 1001 ms; A succeeds → `closed`, `failures = 0`.
  - `it("treats a provider paused in the console like an open breaker")`: `setProviderPaused` → A skipped, B used.
  - `it("keeps breakers separate per provider")`: A open does not change B's state.
- [ ] **Step 2–4:** FAIL → implement fallback ordering in `invoke` → PASS.
- [ ] **Step 5:** Commit `feat(integrations): breaker fallback for every provider`.

### Task 6: Webhook receiver

**Files:**
- Create: `platform/integrations/webhooks.ts`, `app/api/webhooks/[provider]/route.ts`, `app/api/webhooks/[provider]/[connection]/route.ts`
- Modify: migration 0018 (part 2), `shared/events/contracts.ts`, mocks (add a `webhook` spec to each mock), `catalog.ts` (`WebhookSpec`)
- Test: `platform/tests/integrations/webhooks.test.ts`

**Migration (part 2):**
```sql
create table integrations.webhook_receipts (
  provider_key text not null, event_id text not null check (length(event_id) <= 200),
  tenant_id uuid references identity.tenants(id),
  kind text not null, outcome text not null check (outcome in ('published','ignored','failed')),
  received_at timestamptz not null default now(),
  primary key (provider_key, event_id)
);
create table integrations.external_refs (
  tenant_id uuid not null references identity.tenants(id),
  provider_key text not null, external_id text not null,
  entity text not null check (entity in ('lead','call','event')), our_id uuid not null,
  created_at timestamptz not null default now(),
  primary key (tenant_id, provider_key, external_id)
);
-- webhook_receipts: platform_only. external_refs: tenant_isolation. Grants: receipts select, insert, update; refs select, insert, delete.
```

**Interfaces:**
- Produces:
  - `type WebhookSpec = { signatureHeader: string; timestampHeader?: string; verify(raw: string, headers: Headers, secret: string): boolean; parse(raw: string): NormalizedWebhook[] }`
  - `type NormalizedWebhook = { eventId: string; kind: "call.completed" | "email.replied" | "prospect.unsubscribed" | "other"; externalId: string; at: string; detail: { threadId?: string; durationSec?: number; outcome?: string; email?: string; channel?: "email"|"sms"|"call" } }`
  - `hmacSha256Verify(raw: string, signatureHex: string, secret: string, timestamp?: string, toleranceSec = 300): boolean` — `timingSafeEqual`, signed payload `${timestamp}.${raw}` when a timestamp header exists
  - `receiveWebhook(input: { providerKey: string; connectionToken?: string; raw: string; headers: Headers }): Promise<{ status: 200|400|401|404|413; outcome?: string }>` — unknown provider 404; body > 1,000,000 → 413; secret from the vault (platform) or `tenant_connections.webhook_secret_ct` found by `sha256(connectionToken)` (tenant); bad/missing/stale signature 401 (logged as a security signal, no body stored); for each event: `insert … on conflict do nothing` into receipts → duplicate returns 200 `duplicate`; looks up `external_refs` → none: outcome `ignored`; else publishes in the same transaction:
    - `"call.completed": { leadId: string; callId: string; durationSec: number; outcome: string }` (new)
    - `"email.replied": { leadId: string; threadId: string }` (exists)
    - `"prospect.unsubscribed": { leadId: string | null; channel: "email"|"sms"|"call" }` (new, never the address) and calls `privacy.recordOptOut(q, { email })` in the same transaction
  - `linkExternal(q, r: { providerKey; externalId; entity; ourId }): Promise<void>` (used by Task 8)
  - Routes: read `await req.text()` once, call `receiveWebhook`, return status only (no detail in the body).

- [ ] **Step 1: Write the failing tests** (mock outreach webhook secret in the vault; a signer helper in `tests/helpers/webhook.ts`)
  - `it("accepts a correctly signed webhook and publishes email.replied for the right lead")`.
  - `it("rejects a tampered body")` → 401, no receipt, no event.
  - `it("rejects a missing or wrong signature")` → 401.
  - `it("rejects a webhook signed more than five minutes ago")` → 401.
  - `it("processes a repeated event once")`: same payload twice → second `duplicate`, exactly one `email.replied` in `platform.events_outbox`.
  - `it("ignores an event for a prospect we never pushed")` → 200 `ignored`, receipt stored, no event.
  - `it("won't let one business's webhook URL act for another")`: body signed with B's secret posted to A's connection token → 401; signed with A's secret but referencing B's external id → `ignored` (lookup runs under A's tenant).
  - `it("adds an unsubscribed person to the opt-out list without putting their address in the event")`: `isOptedOut` true; event payload has no `@`.
  - `it("refuses oversized bodies and unknown providers")` → 413 / 404.
  - `it("publishes call.completed with duration and outcome")`.
- [ ] **Step 2–4:** FAIL → implement → PASS (`platform/tests/integrations/webhooks.test.ts`, `platform/tests/privacy`).
- [ ] **Step 5:** Commit `feat(integrations): signed, once-only webhook receiver per provider`.

### Task 7: Normalised store and lookup ledger

**Files:**
- Create: `platform/integrations/models.ts`, `store.ts`, `ledger.ts`
- Modify: migration 0018 (part 3), `prospects.ts` (enrichContact checks the store first; findCompanies/findContacts write normalised records; all three go through `invoke`), `platform/privacy` deletion path calls new `eraseSubject` (via the existing pattern in `products/launch/sales/erase.ts`)
- Test: `platform/tests/integrations/store.test.ts`, `platform/tests/integrations/ledger.test.ts`

**Migration (part 3):**
```sql
create table integrations.records (
  tenant_id uuid not null references identity.tenants(id),
  kind text not null check (kind in ('company','contact')),
  source text not null, external_id text not null,
  data jsonb not null,
  email_hash text,                        -- sha256(lower(email)) for deletion requests; never the address
  retrieved_at timestamptz not null default now(),
  last_verified_at timestamptz,
  primary key (tenant_id, kind, source, external_id)
);
create table integrations.lookup_ledger (
  id bigserial primary key,
  tenant_id uuid not null references identity.tenants(id), user_id uuid,
  operation text not null, subject_ref text not null check (length(subject_ref) <= 200),
  provider_key text not null, served_from text not null check (served_from in ('provider','store','mock')),
  cost_cents int not null check (cost_cents >= 0), credits_charged int not null check (credits_charged >= 0),
  job_id bigint, at timestamptz not null default now()
);
-- Both tenant_isolation. records: select, insert, update, delete. lookup_ledger: select, insert only (append-only).
```

**Interfaces:**
- Produces:
  - `Company` = `CompanyHit & { source: string; retrievedAt: string; lastVerifiedAt: string | null }`; `Contact` = `ContactHit & { email: string|null; phone: string|null; source; retrievedAt; lastVerifiedAt }`
  - `normaliseCompany(raw: unknown, source: string): Company` / `normaliseContact(...)`: zod, trims, strips control characters and markup, caps lengths (reuse Apollo's cleaning rules), throws on invalid
  - `storeRecord(q, kind, rec): Promise<void>` — no-op when `termsFor(source).cacheAllowed` is false
  - `findStored(q, kind, externalId, maxAgeDays): Promise<Company | Contact | null>` — this business only
  - `eraseSubject(q, emailHash): Promise<number>`
  - `recordLookup(q, e: { operation; subjectRef; providerKey; servedFrom; costCents; creditsCharged; jobId? }): Promise<void>`
  - `usageForTenant(q, from, to): Promise<{ operation: string; lookups: number; credits: number }[]>` (no provider names; for the business)
  - `costByProvider(q, from, to): Promise<{ providerKey: string; lookups: number; costCents: number; credits: number }[]>` (console only, platform context)

- [ ] **Step 1: Write the failing tests**
  - store: `it("serves a fresh stored contact without calling a provider, and charges the same credits")` (ledger row `served_from='store'`, `cost_cents=0`, credits = price).
  - `it("calls the provider once a contact is older than 90 days")`.
  - `it("never stores data from a provider whose terms don't allow it")` (test adapter with `cacheAllowed: false` → zero rows).
  - `it("keeps one business's stored records from another")` (raw select under B → 0).
  - `it("records source, retrieved and last verified on every company and contact")`.
  - `it("rejects provider data that fails the model, and strips markup from text")`.
  - `it("erases a person's stored records on a deletion request")`.
  - ledger: `it("writes one row per billable lookup with provider, cost to us and credits charged")`; `it("writes nothing for a failed lookup")`; `it("can't be edited or deleted by the app")` (update → permission error); `it("keeps each business's ledger to itself")`; `it("shows businesses their usage without provider names")`.
- [ ] **Step 2–4:** FAIL → implement → PASS (`platform/tests/integrations`, `platform/tests/privacy`, `products/launch/tests/sales`).
- [ ] **Step 5:** Commit `feat(integrations): normalised per-business store and lookup ledger`.

### Task 8: Facade for every contract

**Files:**
- Create: `platform/integrations/index.ts`
- Test: `platform/tests/integrations/facade.test.ts`

**Interfaces:**
- Produces (all take the caller's `withTenant` transaction `q`; none returns a provider name):
  - `data.findCompanies | findContacts | enrichContact` (= today's `prospects.ts` signatures), `data.enrichCompany(q, ref)`, `data.getSignals(q, companyRef)`
  - `outreach.upsertProspect(q, { leadId, prospect: ProspectInput })` — refuses with `OptedOut` when `privacy.isOptedOut({ email })`; on success `linkExternal(entity 'lead')`
  - `outreach.addToSequence(q, { leadId, sequenceId })`, `outreach.pauseProspect(q, { leadId })`, `outreach.getActivity(q, { leadId, since })`
  - `calling.startCall(q, { leadId, to, from, record })` — refuses opted-out numbers; links the call id; `getRecording`, `getTranscript`, `endCall`, `sendText` (refuses opted-out numbers)
  - `calendar.listAvailability`, `createEvent`, `updateEvent`
  - `connections.list`, `connections.disconnect` (re-exports from Task 3)

- [ ] **Step 1: Write the failing tests** (everything on mocks, flags off)
  - `it("runs every contract on the mock adapters with no keys set")` — one call per operation, each returns a value.
  - `it("refuses to push or call a person who opted out")` (Review Focus 5).
  - `it("links pushed prospects so later webhooks find the lead")` (then a signed webhook publishes `email.replied` with that leadId).
  - `it("never puts a provider name in anything it returns")` — JSON of every result doesn't match any `listAdapters()` key except `mock`… which is also stripped (`source` replaced by `"partner"`-free shape).
  - `it("logs every call with business, user, provider, cost, result and time")`.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit `feat(integrations): one facade for data, outreach, calling and calendar`.

### Task 9: Super admin Integrations screen wiring (no visual change)

**Files:**
- Modify: `platform/integrations/live.ts` (`providerHealth` uses the real call log for any registered live adapter, not just Apollo), `app/console/integrations/page.tsx` and `[key]/page.tsx` only if a prop source changes
- Test: `platform/tests/admin/console.test.ts` (extend)

Status, credit balance, last sync, recent errors, rotate key and pause/resume already exist on the designed screen; "disable/enable" is the existing Pause/Resume. This task only makes them true for every registered provider.

- [ ] **Step 1: Failing tests:** `it("shows real status, balance, last sync and errors for any live provider")` with a test adapter; `it("pausing a provider in the console stops calls to it")` (end-to-end through `setProviderPaused` → `invoke` skips it); `it("only the super admin can rotate a key or pause a provider")` (existing, keep green).
- [ ] **Step 2–4:** FAIL → implement → PASS; visual check at 375 px and 1280 px that nothing moved (Playwright screenshot compared by eye).
- [ ] **Step 5:** Commit `feat(console): integrations screen reads every registered provider`.

### Task 10: Audit, full test run, docs, PR

- [ ] Run `npm test` (full suite) and `npx tsc --noEmit` and `npm run lint`. Expected: all green.
- [ ] Audit against `docs/master-build-agent.md` security (ASVS L2: V6 crypto, V8 data protection, V13 API/webhooks), engineering (Twelve-Factor: config in env, backing services swappable) and UX checklists; write findings to `reviews/integrations-foundation-audit.md` and fix any failure.
- [ ] Update `docs/integration-rulebook.md` register (no status changes; note the receiver and token store exist), `docs/build-plan.md` task list, `.env.example` (`CONNECTIONS_ENCRYPTION_KEY`).
- [ ] Push `claude/project-thread-4bn6ck`, open the PR against `main`, note: needs migration 0018 applied and the new Worker secret; conflicts expected only in `runtime.ts` with PR #16 (`limitsFor` line).

---

## Not in this plan (and why)

- Real adapters for Saleshandy, RingCentral, Telnyx, Google/Microsoft calendars, Lusha, TheirStack: each needs its own Rulebook go-live pass. The contracts, registry, tokens and webhook receiver make each one "write one adapter, change nothing else".
- The business-facing "connect your account" screen and OAuth start/callback pages: not on the canvas. The token store and refresh are built and tested so the screen can plug in once it is drawn.
- Call/text/email compliance rules (calling hours, DNC registry, A2P 10DLC, CAN-SPAM footer): the next Rulebook gap, separate plan. This plan only enforces the opt-out list before outreach and calls.
