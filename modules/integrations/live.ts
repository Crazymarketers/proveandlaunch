import "server-only";
import { keepConnectionsAlive } from "./user-connections";
import { rcJobHandlers, renewSubscriptions } from "./ringcentral";
import { purgeMailLog } from "./mail";
import type { Queryable } from "@/shared/db/client";
import { ago } from "@/shared/format";
import type { ProviderHealth } from "./contract";
import { partnerStatus } from "./status";
import { RESEARCH_MODEL_KEY } from "./research-model";
import type { Http } from "./adapters/apollo";
import { getAdapter, isSwitchedOn, listAdapters, resolve, setCatalogHttp } from "./catalog";
import type { DataProvider } from "./ports";
import { ProviderError, asPlatform, drain, enqueue, runProviderJob } from "./runtime";
import { TERMS } from "./terms";
import { pollOutreach } from "./outreach-poll";
import { stopOptedOutEnrolments } from "./outreach";
import { saveRecordingJob } from "./telephony";
import { chargeDueNumbers, settleOrders } from "./numbers";
import { chargeDueRegistrations, checkRegistrations } from "./texting";
import { dncStatus } from "./dnc";
import { openSystemIncident } from "@/modules/admin/alerts";

/**
 * Which providers are live. Each live adapter is behind its own feature flag (APOLLO_ADAPTER=live) and also needs a
 * working key in the vault; otherwise the built-in demo data is used, so turning the flag off is the rollback.
 */
/** Real (non-demo) adapters with a feature flag, from the registry. The mock adapter is never "live". */
const realAdapters = () => listAdapters().filter((d) => d.key !== "mock" && d.flag !== null);
const creditCents = (key: string) => getAdapter(key)?.creditCents ?? 0;
/** What one provider credit costs us, in cents, per provider key. */
export const CREDIT_CENTS: Record<string, number> = new Proxy({} as Record<string, number>, { get: (_, k) => (typeof k === "string" ? creditCents(k) : undefined) });

/** Tests and recorded fixtures replace the network here. */
export function setLiveHttp(h?: Http) { setCatalogHttp(h); }

/** The live data adapter for a provider when its flag is on, else null. The key is read from the vault per call. */
export function liveAdapter(key: string): DataProvider | null {
  return key === "mock" ? null : resolve("data", key);
}
/** Switched on by its flag (any contract). */
export const isLive = (key: string) => { const d = getAdapter(key); return !!d && d.key !== "mock" && d.flag !== null && isSwitchedOn(d); };
/** Providers with a real adapter: their key is pasted on the console, never generated. */
export const hasLiveAdapter = (key: string) => realAdapters().some((d) => d.key === key && (d.ownership === "platform" || !!d.platformAccount));
/** Providers people sign in to themselves (OAuth): the console holds the OAuth app's client secret, not an API key. */
export const takesAppSecret = (key: string) => realAdapters().some((d) => d.key === key && d.ownership !== "platform" && !!d.oauth?.authorizeUrl);

/**
 * The OAuth apps whose client secret is pasted on the console: which Worker secret holds the client ID, whether it is
 * set, and every callback address to register in the provider's app (calendar, mailbox and company email share an app).
 * The console shows this before anyone pastes the secret, so a missing client ID is never a surprise.
 */
const APP_CLIENTS: Record<string, { env: string; paths: string[] }> = {
  GoogleCalendar: { env: "GOOGLE_CALENDAR_CLIENT_ID", paths: ["/api/oauth/GoogleCalendar/callback", "/api/oauth/Gmail/callback", "/api/company-mail/GoogleWorkspaceMail/callback"] },
  Microsoft365: { env: "MICROSOFT_CALENDAR_CLIENT_ID", paths: ["/api/oauth/Microsoft365/callback", "/api/oauth/Outlook/callback", "/api/company-mail/Microsoft365Mail/callback"] },
  RingCentral: { env: "RINGCENTRAL_CLIENT_ID", paths: ["/api/oauth/RingCentral/callback"] },
};
/** The OAuth app's client ID setup for a provider, or null when it takes no app secret. Never the ID's value. */
export function appClientSetup(key: string, env: Record<string, string | undefined> = process.env): { env: string; set: boolean; callbacks: string[] } | null {
  const a = APP_CLIENTS[key];
  if (!a || !takesAppSecret(key)) return null;
  const base = (env.APP_URL ?? "").replace(/\/$/, "");
  return { env: a.env, set: !!(env[a.env] ?? "").trim(), callbacks: a.paths.map((x) => base + x) };
}

/** Checks the key and reads the credit balance and rate-limit use, then records them as the last sync. */
export async function syncProvider(key: string): Promise<{ ok: true; balanceLabel: string } | { ok: false; error: string }> {
  const seq = getAdapter(key)?.platformAccount && isLive(key) ? resolve("outreach", key) : null;
  if (seq) {
    // A sequencer's platform account has no credits: checking the key is reading its sequences.
    try {
      const n = (await runProviderJob(key, { tenantId: null, userId: null }, "sync", {}, (signal) => seq.listSequences({ signal }))).length;
      const label = `Key works · ${n} sequence${n === 1 ? "" : "s"}`;
      await asPlatform(async (q) => {
        await q.query("update integrations.providers set credit_label = $2, last_sync_at = now(), adapter_version = $3 where key = $1", [key, label, getAdapter(key)?.version ?? "1.0.0"]);
        await recordKeyCheck(q, key, { ok: true, note: label });
      });
      return { ok: true, balanceLabel: label };
    } catch (e) { await keyRefused(key, e); return { ok: false, error: e instanceof ProviderError ? e.message : "Sync failed" }; }
  }
  // Platform email has no credits or balance to read; its key is checked by every send (failures open an incident).
  if (getAdapter(key)?.mail) return isLive(key) ? { ok: true, balanceLabel: "No credits · key checked on each send" } : { ok: false, error: `${key} isn’t switched on. Set ${getAdapter(key)?.flag}=live first.` };
  const a = liveAdapter(key);
  if (!a) return { ok: false, error: `${key} isn’t switched on. Set ${getAdapter(key)?.flag ?? "its flag"}=live first.` };
  try {
    const s = await runProviderJob(key, { tenantId: null, userId: null }, "sync", {}, (signal) => a.sync({ signal }));
    await asPlatform(async (q) => {
      await q.query("update integrations.providers set credit_balance = $2, credit_label = $3, last_sync_at = now(), adapter_version = $4 where key = $1",
        [key, s.balance, s.balanceLabel, getAdapter(key)?.version ?? "1.0.0"]);
      await q.query("update integrations.provider_state set rate_limit_pct = $2 where provider_id = (select id from integrations.providers where key = $1)", [key, s.rateLimitPct]);
      await recordKeyCheck(q, key, { ok: true, note: s.balanceLabel });
    });
    return { ok: true, balanceLabel: s.balanceLabel };
  } catch (e) {
    await keyRefused(key, e);
    return { ok: false, error: e instanceof ProviderError ? e.message : "Sync failed" };
  }
}

/** A sync (manual or scheduled) is also a key check: a refused key turns the console red without anyone pressing Check. */
async function keyRefused(key: string, e: unknown) {
  // No key yet is "Not connected", not a refused key.
  if (!(e instanceof ProviderError) || e.kind !== "auth" || /No key in the vault/.test(e.message)) return;
  const r = explainFailure(key, e);
  await asPlatform((q) => recordKeyCheck(q, key, r)).catch(() => undefined);
}

/** Scheduled work: sync every live provider, retry due jobs, and drop cached searches older than their terms allow. */
export async function runScheduled(): Promise<{ done: number; failed: number; outreachPolled?: number; sequencesStoppedForOptOut?: number; keysDueForRotation?: number; numbersCharged?: number; numbersSuspended?: number }> {
  await asPlatform(async (q) => {
    for (const key of realAdapters().map((d) => d.key).filter((k) => isLive(k) && !!liveAdapter(k))) {
      const pending = (await q.query<{ n: number }>("select count(*)::int n from integrations.jobs where provider_key = $1 and operation = 'sync' and status = 'queued'", [key])).rows[0].n;
      if (!pending) await enqueue(q, { providerKey: key, operation: "sync" });
    }
    await enqueue(q, { providerKey: "all", operation: "retention", maxAttempts: 1 });
  });
  // People's own sign-ins (e.g. a rep's RingCentral) are refreshed before their refresh token lapses.
  await keepConnectionsAlive().catch((e: Error) => console.error(JSON.stringify({ level: "error", msg: "keep-alive failed", error: e.message.slice(0, 200) })));
  await renewSubscriptions().catch((e: Error) => console.error(JSON.stringify({ level: "error", msg: "subscription renewal failed", error: e.message.slice(0, 200) })));
  const jobs = await drain({
    ...rcJobHandlers(),
    sync: async (j) => { const r = await syncProvider(j.providerKey); if (!r.ok) throw new Error(r.error); },
    retention: async () => { await asPlatform(async (q) => { await purgeCache(q); await purgeMailLog(q); }); },
    "calling.saveRecording": saveRecordingJob,
  });
  // Calling and texting: monthly number charges, orders that finished, carrier registrations, and the Do Not Call list's age.
  await settleOrders();
  const numbers = await chargeDueNumbers();
  await checkRegistrations();
  await chargeDueRegistrations();
  if (isLive("Telnyx")) await asPlatform(async (q) => {
    if (!(await dncStatus(q)).fresh) await openSystemIncident(q, { title: "Do Not Call list out of date: calls are paused",
      summary: "The national Do Not Call list hasn’t been refreshed in 31 days, so no calls can be placed. Import a fresh FTC download in Integrations → Calling.", affected: ["Calling"] });
  });
  // Email sequences whose webhooks aren't delivering: read their activity instead.
  const polled = await pollOutreach();
  // Anyone added to the shared opt-out list since the last run: their sequences stop in every business.
  const optOuts = await stopOptedOutEnrolments().catch((e: Error) => { console.error(JSON.stringify({ level: "error", msg: "opt-out sweep failed", error: e.message.slice(0, 200) })); return { stopped: 0, failed: 1 }; });
  // Platform keys past their rotate-by date (Rulebook 5: rotate at least every 90 days).
  const keysDue = await alertKeysDue().catch((e: Error) => { console.error(JSON.stringify({ level: "error", msg: "key rotation check failed", error: e.message.slice(0, 200) })); return 0; });
  return { ...jobs, outreachPolled: polled.events, sequencesStoppedForOptOut: optOuts.stopped, keysDueForRotation: keysDue, numbersCharged: numbers.charged, numbersSuspended: numbers.suspended };
}

/**
 * Rulebook 5: platform keys are rotated at least every 90 days. A key past its rotate-by date opens one incident per
 * provider for the super admin (the console's key card shows the date too). Returns how many keys are overdue.
 */
export async function alertKeysDue(): Promise<number> {
  return asPlatform(async (q) => {
    const due = (await q.query<{ key: string; name: string; rotate_by: Date }>(`select p.key, p.display_name name, k.rotate_by from integrations.provider_keys k
      join integrations.providers p on p.id = k.provider_id where k.revoked_at is null and k.rotate_by < now()`)).rows;
    for (const d of due)
      await openSystemIncident(q, { title: `${d.name} key is due for rotation`, affected: ["Integrations"],
        summary: `The ${d.name} key passed its rotate-by date (${d.rotate_by.toISOString().slice(0, 10)}). Rotate it in Integrations → ${d.name}; the new key gets a fresh 90-day date.` });
    return due.length;
  });
}

/** Deletes cached search results past their provider's reuse window, or from providers whose terms don't allow caching. */
export async function purgeCache(q: Queryable): Promise<number> {
  let n = 0;
  for (const [source, t] of Object.entries(TERMS))
    n += (await q.query("delete from integrations.query_cache where provider_key = $1 and ($2::boolean is false or retrieved_at < now() - make_interval(days => $3))",
      [source, t.cacheAllowed, t.searchReuseDays])).rowCount ?? 0;
  n += (await q.query("delete from integrations.query_cache where provider_key <> all($1::text[])", [Object.keys(TERMS)])).rowCount ?? 0;
  return n;
}

/**
 * The console's health card for one provider, from the call log only: real calls, errors and speed for the last 24 hours.
 * A provider that isn't switched on shows what it really did (usually nothing), never sample figures; its balance line
 * says why there is no balance. Business names are resolved by the caller (tenantId on each error).
 */
export type LiveHealth = Omit<ProviderHealth, "recentErrors"> & { live: boolean; recentErrors: (ProviderHealth["recentErrors"][number] & { tenantId: string | null })[] };
/** A provider's health for the console: live figures when its adapter is switched on, else the demo figures. */
export async function providerHealth(q: Queryable, key: string): Promise<LiveHealth> {
  return (await providerHealthMany(q, [key])).get(key)!;
}

const HEALTH_ACTION: Record<string, string> = { timeout: "Retried, then used stored data", rate_limited: "Waited, then retried", circuit_open: "Paused, stored data used",
  auth_failed: "Calls stopped until the key is replaced", error: "Retried" };

/**
 * Health for many providers in three queries in all (the console's partner list used to run three per partner, about
 * 150 one after another once the assistant tools were added). Same figures as providerHealth.
 */
export async function providerHealthMany(q: Queryable, keys: string[]): Promise<Map<string, LiveHealth>> {
  const ps = (await q.query<{ id: string; key: string; credit_balance: number | null; credit_label: string | null; last_sync_at: Date | null; rate_limit_pct: number | null; key_type: string }>(
    `select p.id, p.key, p.credit_balance, p.credit_label, p.last_sync_at, p.key_type, s.rate_limit_pct from integrations.providers p
     left join integrations.provider_state s on s.provider_id = p.id where p.key = any($1::text[])`, [keys])).rows;
  const ids = ps.map((p) => p.id);
  const stats = new Map((await q.query<{ provider_id: string; n: number; bad: number; ms: number | null }>(`select provider_id, count(*)::int n,
      count(*) filter (where result not in ('ok','cached'))::int bad, avg(duration_ms) filter (where result = 'ok')::int ms
    from integrations.provider_calls where provider_id = any($1::uuid[]) and at > now() - interval '24 hours' group by provider_id`, [ids])).rows.map((r) => [r.provider_id, r]));
  const errs = new Map<string, { at: Date; error: string | null; result: string; tenant_id: string | null; n: number }[]>();
  for (const e of (await q.query<{ provider_id: string; at: Date; error: string | null; result: string; tenant_id: string | null; n: number }>(`select provider_id, at, error, result, tenant_id, n from (
      select provider_id, max(at) at, error, result, tenant_id, count(*)::int n, row_number() over (partition by provider_id order by max(at) desc) rn
      from integrations.provider_calls where provider_id = any($1::uuid[]) and result not in ('ok','cached') and at > now() - interval '24 hours'
      group by provider_id, error, result, tenant_id) x where rn <= 8 order by provider_id, at desc`, [ids])).rows)
    errs.set(e.provider_id, [...(errs.get(e.provider_id) ?? []), e]);
  const byKey = new Map(ps.map((p) => [p.key, p]));
  const out = new Map<string, LiveHealth>();
  for (const key of keys) {
    const live = isLive(key);
    const p = byKey.get(key);
    if (!p) {
      out.set(key, { key, live, calls: "0", errorRatePct: 0, latencyMs: 0, rateLimitPct: 0, balance: { label: "Not connected", amount: null, lowBelow: null }, lastSync: "Never", errors24h: 0, recentErrors: [] });
      continue;
    }
    const s = stats.get(p.id) ?? { n: 0, bad: 0, ms: null };
    const offLabel = p.key_type === "Customer sign-in" ? "Held by each business" : isServerSecret(key) ? "Not tracked" : getAdapter(key) ? "Not switched on" : "Not needed";
    out.set(key, {
      key, live, calls: s.n.toLocaleString("en-US"), errorRatePct: s.n ? Math.round((s.bad / s.n) * 1000) / 10 : 0, latencyMs: s.ms ?? 0, rateLimitPct: live ? (p.rate_limit_pct ?? 0) : 0,
      balance: live ? { label: p.credit_label ?? "Not synced yet", amount: p.credit_balance, lowBelow: 500 } : { label: offLabel, amount: null, lowBelow: null },
      lastSync: p.last_sync_at ? ago(p.last_sync_at) : "Never",
      errors24h: s.bad,
      recentErrors: (errs.get(p.id) ?? []).map((e) => ({ at: e.at.toISOString().slice(11, 16), error: e.error ?? e.result, business: e.tenant_id ? "" : "All businesses", tenantId: e.tenant_id, count: e.n, action: HEALTH_ACTION[e.result] ?? "Retried" })),
    });
  }
  return out;
}

/**
 * Names of providers in "Errors" right now, for the console header and overview. One query for every provider, using
 * the same rule as the Integrations screens (status.ts), so the header can't say "all normal" while a partner is failing.
 */
export async function failingProviders(q: Queryable): Promise<string[]> {
  const r = await q.query<{ key: string; display_name: string; paused: boolean; status: string; has_key: boolean; check_ok: boolean | null; n: number; bad: number; ms: number | null;
    server_check_ok: boolean | null; server_check_last4: string | null }>(`
    select p.key, p.display_name, p.paused, p.status, k.id is not null has_key, k.check_ok, p.server_check_ok, p.server_check_last4,
      coalesce(c.n, 0)::int n, coalesce(c.bad, 0)::int bad, c.ms
    from integrations.providers p
    left join lateral (select id, check_ok from integrations.provider_keys k where k.provider_id = p.id and (k.revoked_at is null or k.revoked_at > now())
      order by k.created_at desc limit 1) k on true
    left join lateral (select count(*) n, count(*) filter (where result not in ('ok','cached')) bad, avg(duration_ms) filter (where result = 'ok')::int ms
      from integrations.provider_calls c where c.provider_id = p.id and c.at > now() - interval '24 hours') c on true
    order by p.sort`);
  return r.rows.filter((x) => {
    // A server secret (Stripe, the assistant's model) has no vault key: it has a key when the Worker secret is set, and a
    // check counts only if it was for the key set now.
    const srv = serverSecretStatus(x.key);
    const hasKey = srv ? srv.set : x.has_key;
    const checkOk = srv ? (srv.set && x.server_check_last4 === srv.last4 ? x.server_check_ok : null) : x.check_ok;
    return partnerStatus({ paused: x.paused, connection: x.status, needsKey: needsKey(x.key), hasKey, checkOk,
      live: isLive(x.key), calls24h: x.n, errors24h: x.bad, latencyMs: x.ms ?? 0 }) === "Errors";
  }).map((x) => x.display_name);
}
/** It takes a platform key or an OAuth app secret on the console, or a server secret in Cloudflare. */
export const needsKey = (key: string) => hasLiveAdapter(key) || takesAppSecret(key) || key === RESEARCH_MODEL_KEY || isServerSecret(key) || isAssistantPartner(key);
/**
 * Partners whose key or token is pasted on the console: live adapters, OAuth apps and the personal assistant's tools
 * (which have no adapter yet; their key is checked by assistant-tools.ts).
 */
export const takesConsoleKey = (key: string) => hasLiveAdapter(key) || takesAppSecret(key) || isAssistantPartner(key);
export { ASSISTANT_TOOLS, assistantInfo, assistantTool, isAssistantPartner, type AssistantTool } from "./assistant-tools";
import { isAssistantPartner } from "./assistant-tools";
export { isServerSecret, serverSecretStatus, checkServerSecret, recordServerSecretCheck, storedServerSecretCheck, type ServerSecretStatus, type ServerSecretCheck } from "./server-secrets";
import { isServerSecret, serverSecretStatus } from "./server-secrets";
// Console-facing: the key check and the status rule (the console imports integrations only through live, registry, routing).
export { checkProviderKey, checkResearchModelKey, listResearchModels, recordKeyCheck, type KeyCheck } from "./key-check";
import { explainFailure, recordKeyCheck } from "./key-check";
export { headerHealth, partnerStatus, type PartnerStatus, type StatusInput } from "./status";
