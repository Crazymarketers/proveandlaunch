/**
 * The integrations module's tables (providers, keys, calls, routing) as functions other modules may call,
 * inside the caller's transaction. Keys are only ever handled as prefix + last four; the secret stays in the vault.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";

// ---------- Usage ----------

/** Credits charged and provider cost per business over a period, for the console's usage and margin views. */
export async function usageByTenant(q: Queryable, from: Date, to: Date): Promise<Map<string, { credits: number; costCents: number }>> {
  const r = await q.query<{ tenant_id: string; credits: number; cents: string }>(
    "select tenant_id, coalesce(sum(credits),0)::int credits, coalesce(sum(cost_cents),0)::bigint cents from integrations.provider_calls where at >= $1 and at < $2 and tenant_id is not null group by tenant_id", [from, to]);
  return new Map(r.rows.map((x) => [x.tenant_id, { credits: x.credits, costCents: Number(x.cents) }]));
}
/** Credits used per operation key for one business in a period, most first. */
export async function usageByOperation(q: Queryable, tenantId: string, from: Date, to: Date): Promise<{ operation: string; credits: number }[]> {
  return (await q.query<{ operation: string; credits: number }>(`select operation, sum(credits)::int credits from integrations.provider_calls
    where tenant_id = $1 and at >= $2 and at < $3 and credits > 0 group by 1 order by 2 desc`, [tenantId, from, to])).rows;
}
/** Daily credits per operation for one business over the last `days` days, newest first. */
export async function dailyUsage(q: Queryable, tenantId: string, days = 30, limit = 50): Promise<{ day: Date; operation: string; credits: number }[]> {
  return (await q.query<{ day: Date; operation: string; credits: number }>(`select date_trunc('day', at) as day, operation, sum(credits)::int credits from integrations.provider_calls
    where tenant_id = $1 and at > now() - make_interval(days => $2) and credits > 0 group by 1, 2 order by 1 desc, 3 desc limit $3`, [tenantId, days, limit])).rows;
}

// ---------- Providers and keys ----------

/** Provider keys and names only, for console search. */
export async function providerNames(q: Queryable): Promise<{ key: string; name: string }[]> {
  return (await q.query<{ key: string; name: string }>("select key, display_name as name from integrations.providers order by sort")).rows;
}

/** One provider as the super admin console shows it (platform-only: businesses never see this). */
export type ProviderRecord = { id: string; key: string; name: string; pillar: string; seenAs: string; keyType: string; usedFor: string; backup: string; paused: boolean; connection: string;
  spendCapCents: number | null; sort: number };
type ProviderRow = { id: string; key: string; display_name: string; pillar: string; business_label: string; key_type: string; used_for: string; backup: string; paused: boolean; status: string; spend_cap_cents: string | null; sort: number };
const toProvider = (p: ProviderRow): ProviderRecord => ({ id: p.id, key: p.key, name: p.display_name, pillar: p.pillar, seenAs: p.business_label, keyType: p.key_type, usedFor: p.used_for,
  backup: p.backup, paused: p.paused, connection: p.status, spendCapCents: p.spend_cap_cents == null ? null : Number(p.spend_cap_cents), sort: p.sort });

/** checkOk/checkNote/checkedAt: the last time the key was checked with the provider (null = never checked). */
export type KeyRecord = { id: string; prefix: string; last4: string; rotateBy: Date | null; createdAt: Date; revokedAt: Date | null;
  checkedAt?: Date | null; checkOk?: boolean | null; checkNote?: string | null };
type KeyRow = { id: string; prefix: string; last4: string; rotate_by: Date | null; created_at: Date; revoked_at: Date | null; checked_at?: Date | null; check_ok?: boolean | null; check_note?: string | null };
const toKey = (k: KeyRow): KeyRecord => ({ id: k.id, prefix: k.prefix, last4: k.last4, rotateBy: k.rotate_by, createdAt: k.created_at, revokedAt: k.revoked_at,
  checkedAt: k.checked_at ?? null, checkOk: k.check_ok ?? null, checkNote: k.check_note ?? null });

/** Every provider with its latest key (masked parts only) and its partner cost for the period. */
export async function listProviders(q: Queryable, from: Date, to: Date): Promise<(ProviderRecord & { key_: KeyRecord | null; costCents: number })[]> {
  const r = await q.query<ProviderRow & { k_id: string | null; prefix: string; last4: string; rotate_by: Date | null; key_created: Date; revoked_at: Date | null; cost_cents: string;
    checked_at: Date | null; check_ok: boolean | null; check_note: string | null }>(`
    select p.*, k.id k_id, k.prefix, k.last4, k.rotate_by, k.created_at key_created, k.revoked_at, k.checked_at, k.check_ok, k.check_note,
      coalesce((select sum(cost_cents) from integrations.provider_calls c where c.provider_id = p.id and c.at >= $1 and c.at < $2), 0)::bigint cost_cents
    from integrations.providers p
    left join lateral (select * from integrations.provider_keys k where k.provider_id = p.id order by k.created_at desc limit 1) k on true
    order by p.sort`, [from, to]);
  return r.rows.map((x) => ({ ...toProvider(x), costCents: Number(x.cost_cents),
    key_: x.k_id ? toKey({ id: x.k_id, prefix: x.prefix, last4: x.last4, rotate_by: x.rotate_by, created_at: x.key_created, revoked_at: x.revoked_at,
      checked_at: x.checked_at, check_ok: x.check_ok, check_note: x.check_note }) : null }));
}
/** One provider by its key, or null if it isn't registered. */
export async function getProvider(q: Queryable, key: string): Promise<ProviderRecord | null> {
  const r = await q.query<ProviderRow>("select * from integrations.providers where key = $1", [key]);
  return r.rows[0] ? toProvider(r.rows[0]) : null;
}
/** Saves whether a provider is paused for every business (the console command checks permission and audits). */
export async function setProviderPaused(q: Queryable, id: string, paused: boolean): Promise<void> {
  await q.query("update integrations.providers set paused = $2 where id = $1", [id, paused]);
}
/** Saves whether a provider is connected, clearing its last error when it changes. */
export async function setProviderStatus(q: Queryable, id: string, status: "connected" | "disconnected"): Promise<void> {
  await q.query("update integrations.providers set status = $2, last_error = null where id = $1", [id, status]);
}
/** Saves the provider's monthly spend cap, in cents. */
export async function setSpendCap(q: Queryable, id: string, cents: number): Promise<void> {
  await q.query("update integrations.providers set spend_cap_cents = $2 where id = $1", [id, cents]);
}
/** The newest key; with `working`, only one not yet revoked (or still in its grace period). */
export async function latestKey(q: Queryable, providerId: string, opts: { working?: boolean } = {}): Promise<KeyRecord | null> {
  const r = await q.query<KeyRow>(`select id, prefix, last4, rotate_by, created_at, revoked_at from integrations.provider_keys where provider_id = $1
    ${opts.working ? "and (revoked_at is null or revoked_at > now())" : ""} order by created_at desc limit 1`, [providerId]);
  return r.rows[0] ? toKey(r.rows[0]) : null;
}
/** Records a new key: only the vault reference, its prefix and last four characters, never the key itself. */
export async function addKey(q: Queryable, k: { providerId: string; prefix: string; last4: string; vaultRef: string }): Promise<void> {
  await q.query("insert into integrations.provider_keys(provider_id, prefix, last4, vault_ref) values ($1,$2,$3,$4)", [k.providerId, k.prefix, k.last4, k.vaultRef]);
}
/** `at` null restores the key; a future time keeps it working until then. */
export async function setKeyRevokedAt(q: Queryable, keyId: string, at: Date | null): Promise<void> {
  await q.query("update integrations.provider_keys set revoked_at = $2 where id = $1", [keyId, at]);
}

// ---------- Routing ----------

/** Every business's routing choices (which provider serves which capability). */
export async function routes(q: Queryable): Promise<Map<string, Record<string, string>>> {
  const r = await q.query<{ tenant_id: string; choices: Record<string, string> }>("select tenant_id, choices from integrations.routing");
  return new Map(r.rows.map((x) => [x.tenant_id, x.choices]));
}
/** A business's own routing choices (only its overrides; anything missing follows the platform default). */
export async function getRoute(q: Queryable, tenantId: string): Promise<Record<string, string> | null> {
  return (await q.query<{ choices: Record<string, string> }>("select choices from integrations.routing where tenant_id = $1", [tenantId])).rows[0]?.choices ?? null;
}
/** Saves a business's own routing choices (only the capabilities that differ from the platform default). */
export async function saveRoute(q: Queryable, tenantId: string, choices: Record<string, string>): Promise<void> {
  await q.query(`insert into integrations.routing(tenant_id, choices, updated_at) values ($1,$2, now())
    on conflict (tenant_id) do update set choices = excluded.choices, updated_at = now()`, [tenantId, choices]);
}
/** The platform default routing choices (migration 0076). Empty means the built-in default for everything. */
export async function defaultRoute(q: Queryable): Promise<Record<string, string>> {
  return (await q.query<{ choices: Record<string, string> }>("select choices from integrations.default_routing where id")).rows[0]?.choices ?? {};
}
/** Saves the platform default routing choices. */
export async function saveDefaultRoute(q: Queryable, choices: Record<string, string>, userId: string): Promise<void> {
  await q.query(`insert into integrations.default_routing(id, choices, updated_by, updated_at) values (true, $1, $2, now())
    on conflict (id) do update set choices = excluded.choices, updated_by = excluded.updated_by, updated_at = now()`, [choices, userId]);
}

// ---------- Vault ----------

/** Stores a provider secret, encrypted with VAULT_ENCRYPTION_KEY. Only the ciphertext is ever written. */
export async function putSecret(q: Queryable, ref: string, ciphertext: string): Promise<void> {
  await q.query("insert into integrations.vault_secrets(ref, ciphertext) values ($1, $2)", [ref, ciphertext]);
}
/** The ciphertext of the provider's newest working key, or null when none is in the vault. */
export async function workingCiphertext(q: Queryable, providerKey: string): Promise<string | null> {
  return (await q.query<{ ciphertext: string }>(`select v.ciphertext from integrations.provider_keys k join integrations.providers p on p.id = k.provider_id
    join integrations.vault_secrets v on v.ref = k.vault_ref where p.key = $1 and (k.revoked_at is null or k.revoked_at > now()) order by k.created_at desc limit 1`, [providerKey])).rows[0]?.ciphertext ?? null;
}
