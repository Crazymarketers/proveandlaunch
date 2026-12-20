/**
 * Accounts each person connects for themselves (a rep's own RingCentral, their own calendar). Tokens are stored per
 * business AND per person, encrypted with CONNECTIONS_ENCRYPTION_KEY and bound to tenant + user + provider, so a row
 * copied to anyone else won't decrypt. Row-level security lets only that person read their row; the owner sees who
 * is connected through teamConnectionStatus(), which carries no secret. Nothing here returns a token to a page:
 * userAccessToken() is only used by the integrations call path when it calls the provider.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";
import { withTenant, type TenantContext } from "@/shared/db/tenant";
import { audit } from "@/shared/security/audit";
import { decryptConnection, encryptConnection, hashToken, newToken } from "@/shared/security/crypto";
import { publish } from "@/shared/events/outbox";
import { assertCan, BUSINESS_ROLES, type Actor, type BusinessRole } from "@/modules/identity/permissions";
import { getAdapter, type OAuthTokens } from "./catalog";
import { ProviderError, type FailureKind } from "./errors";
import { asPlatform } from "./runtime";

/** Where a person's connected account stands. */
export type UserConnectionStatus = "active" | "needs_reconnect" | "disconnected";
/** A person's own connected account (calendar, phone line). Never the tokens. */
export type UserConnectionSummary = { id: string; providerKey: string; accountLabel: string; status: UserConnectionStatus; expiresAt: Date | null; scopes: string[] };

/** Refresh when the access token has less than this left. */
export const REFRESH_BEFORE_MS = 300_000;
/** The scheduled refresher keeps idle sign-ins alive: it refreshes when the refresh token itself has less than this left. */
export const KEEP_ALIVE_BEFORE_MS = 2 * 86400_000;

type Column = "access" | "refresh" | "webhook";
const aad = (tenantId: string, userId: string, providerKey: string, column: Column) => `${tenantId}:${userId}:${providerKey}:${column}`;

type Row = { id: string; tenant_id: string; user_id: string; provider_key: string; account_label: string; status: UserConnectionStatus; expires_at: Date | null;
  refresh_expires_at: Date | null; scopes: string[]; access_ct: string; refresh_ct: string | null; external_account_id: string | null; external_user_id: string | null };
const COLS = "id, tenant_id, user_id, provider_key, account_label, status, expires_at, refresh_expires_at, scopes, access_ct, refresh_ct, external_account_id, external_user_id";
const summary = (r: Row): UserConnectionSummary => ({ id: r.id, providerKey: r.provider_key, accountLabel: r.account_label, status: r.status, expiresAt: r.expires_at, scopes: r.scopes });

/** The adapter definition for a provider people connect themselves. Throws for any other. */
export function userAdapter(providerKey: string) {
  const def = getAdapter(providerKey);
  if (!def || def.ownership !== "user") throw new Error("That provider isn't connected per person");
  return def;
}

/** A person's account to store (tokens are encrypted before storage). expiresAt null = a sign-in that doesn't expire and is never refreshed (an IMAP/SMTP app password). */
export type UserConnectionInput = Omit<OAuthTokens, "expiresAt"> & { expiresAt: Date | null; providerKey: string; accountLabel: string; scopes: string[] };

/**
 * Stores (or replaces) the signed-in person's own account for a provider. Anyone who sells (owner or salesperson)
 * connects their own; nobody connects for someone else: the row is always the actor's. Audited in the same transaction.
 */
export async function saveUserConnection(q: Queryable, actor: Actor, input: UserConnectionInput): Promise<UserConnectionSummary> {
  assertCan(actor, "sales.workspace", { tenantId: actor.tenantId });
  const tenantId = actor.tenantId!, userId = actor.userId, key = input.providerKey;
  userAdapter(key);
  const label = input.accountLabel.trim().slice(0, 120);
  if (!label || !input.accessToken) throw new Error("An account needs a label and an access token");
  const scopes = input.scopes.slice(0, 50).map((s) => s.slice(0, 100));
  const r = await q.query<Row>(`insert into integrations.user_connections(tenant_id, user_id, provider_key, account_label, external_account_id, external_user_id,
      access_ct, refresh_ct, expires_at, refresh_expires_at, scopes, status, refreshed_at)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'active', now())
    on conflict (tenant_id, user_id, provider_key) do update set account_label = excluded.account_label, external_account_id = excluded.external_account_id,
      external_user_id = excluded.external_user_id, access_ct = excluded.access_ct, refresh_ct = excluded.refresh_ct, expires_at = excluded.expires_at,
      refresh_expires_at = excluded.refresh_expires_at, scopes = excluded.scopes, status = 'active', refreshed_at = now()
    returning ${COLS}`,
    [tenantId, userId, key, label, input.externalAccountId?.slice(0, 100) ?? null, input.externalUserId?.slice(0, 100) ?? null,
      encryptConnection(input.accessToken, aad(tenantId, userId, key, "access")),
      input.refreshToken ? encryptConnection(input.refreshToken, aad(tenantId, userId, key, "refresh")) : null,
      input.expiresAt, input.refreshExpiresAt ?? null, scopes]);
  await audit(q, { action: "integration.user_connected", targetType: "user_connection", targetId: r.rows[0].id, metadata: { providerKey: key, scopes } });
  await publish(q, { type: "integration.connected", payload: { providerKey: key } });
  return summary(r.rows[0]);
}

/**
 * The provider refused the signed-in person's saved sign-in (a changed app password, a revoked app): mark it for
 * reconnecting so the person is told, instead of failing quietly on every call. Audited. Runs in its own transaction so
 * the mark survives the caller's failed work.
 */
export async function markUserConnectionRejected(q: Queryable, providerKey: string): Promise<void> {
  const ctx = await contextOf(q);
  await withTenant(ctx, async (tq) => {
    const r = await tq.query<{ id: string }>("update integrations.user_connections set status = 'needs_reconnect' where user_id = $1 and provider_key = $2 and status = 'active' returning id",
      [ctx.userId, providerKey]);
    if (!r.rows[0]) return;
    await audit(tq, { action: "integration.user_connection_expired", targetType: "user_connection", targetId: r.rows[0].id, metadata: { providerKey, why: "sign-in refused" } });
    await publish(tq, { type: "integration.connection_expired", payload: { providerKey } });
  });
}

/** The signed-in person's own connected accounts, without any secret. */
export async function listUserConnections(q: Queryable): Promise<UserConnectionSummary[]> {
  return (await q.query<Row>(`select ${COLS} from integrations.user_connections where user_id = app.current_user_id() order by provider_key`)).rows.map(summary);
}

/** The signed-in person's connection to one provider, if any (no secret). */
export async function myConnection(q: Queryable, providerKey: string): Promise<(UserConnectionSummary & { externalAccountId: string | null; externalUserId: string | null }) | null> {
  const r = (await q.query<Row>(`select ${COLS} from integrations.user_connections where user_id = app.current_user_id() and provider_key = $1`, [providerKey])).rows[0];
  return r ? { ...summary(r), externalAccountId: r.external_account_id, externalUserId: r.external_user_id } : null;
}

/** Owner: who on the team has connected a provider and whether it still works. No tokens, no provider ids. */
export async function teamConnectionStatus(q: Queryable, actor: Actor, providerKey: string): Promise<{ userId: string; status: UserConnectionStatus; accountLabel: string; refreshedAt: Date | null }[]> {
  assertCan(actor, "team.manage", { tenantId: actor.tenantId });
  return (await q.query<{ user_id: string; status: UserConnectionStatus; account_label: string; refreshed_at: Date | null }>(
    "select * from integrations.user_connection_status($1)", [providerKey])).rows.map((r) => ({ userId: r.user_id, status: r.status, accountLabel: r.account_label, refreshedAt: r.refreshed_at }));
}

/**
 * Disconnects the signed-in person's account: asks the provider to end the session (best effort, five seconds), then
 * wipes the ciphertext (not just a flag). Audited.
 */
export async function disconnectUserConnection(q: Queryable, actor: Actor, providerKey: string): Promise<void> {
  assertCan(actor, "sales.workspace", { tenantId: actor.tenantId });
  const row = (await q.query<Row>(`select ${COLS} from integrations.user_connections where user_id = $1 and provider_key = $2 for update`, [actor.userId, providerKey])).rows[0];
  if (!row || row.status === "disconnected") return;
  const revoke = getAdapter(providerKey)?.oauth?.revoke;
  if (revoke && row.access_ct) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 5000);
    try { await revoke(decryptConnection(row.access_ct, aad(row.tenant_id, row.user_id, providerKey, "access")), ac.signal); }
    catch { /* the provider session will still expire on its own; our copy is wiped below either way */ }
    finally { clearTimeout(timer); }
  }
  await q.query(`update integrations.user_connections set access_ct = '', refresh_ct = null, webhook_secret_ct = null, webhook_token_hash = null,
    expires_at = null, refresh_expires_at = null, status = 'disconnected' where id = $1`, [row.id]);
  await audit(q, { action: "integration.user_disconnected", targetType: "user_connection", targetId: row.id, metadata: { providerKey } });
  await publish(q, { type: "integration.disconnected", payload: { providerKey } });
}

async function contextOf(q: Queryable): Promise<TenantContext> {
  const r = (await q.query<{ t: string | null; u: string | null; r: string | null }>("select app.current_tenant() t, app.current_user_id() u, app.current_role() r")).rows[0];
  if (!r?.t || !r.u) throw new ProviderError("auth", "A person's account needs a signed-in person");
  return { tenantId: r.t, userId: r.u, role: ((BUSINESS_ROLES as readonly string[]).includes(r.r ?? "") ? r.r : "sales") as BusinessRole };
}

type Refreshed = { token: string } | { error: string; kind?: FailureKind };

/** Refreshes one locked row. Only a refresh the provider refuses (or one we can't try) needs the person to reconnect. */
async function refreshRow(tq: Queryable, row: Row): Promise<Refreshed> {
  const key = row.provider_key;
  const oauth = getAdapter(key)?.oauth;
  try {
    if (!oauth || !row.refresh_ct) throw new Error("No refresh token");
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 10_000);
    let next: OAuthTokens;
    try { next = await oauth.refresh(decryptConnection(row.refresh_ct, aad(row.tenant_id, row.user_id, key, "refresh")), ac.signal); }
    finally { clearTimeout(timer); }
    await tq.query(`update integrations.user_connections set access_ct = $2, refresh_ct = coalesce($3, refresh_ct), expires_at = $4,
        refresh_expires_at = coalesce($5, refresh_expires_at), refreshed_at = now() where id = $1`,
      [row.id, encryptConnection(next.accessToken, aad(row.tenant_id, row.user_id, key, "access")),
        next.refreshToken ? encryptConnection(next.refreshToken, aad(row.tenant_id, row.user_id, key, "refresh")) : null, next.expiresAt, next.refreshExpiresAt ?? null]);
    return { token: next.accessToken };
  } catch (e) {
    const refused = !(e instanceof ProviderError) || e.kind === "auth" || e.kind === "bad_request";
    if (!refused) return { error: "The account's provider didn't answer. Try again shortly.", kind: e.kind };
    await tq.query("update integrations.user_connections set status = 'needs_reconnect' where id = $1", [row.id]);
    await audit(tq, { action: "integration.user_connection_expired", tenantId: row.tenant_id, targetType: "user_connection", targetId: row.id, metadata: { providerKey: key } });
    await publish(tq, { type: "integration.connection_expired", tenantId: row.tenant_id, payload: { providerKey: key } });
    return { error: "Your sign-in expired. Connect your account again." };
  }
}

/**
 * The signed-in person's access token for a provider, refreshed first when it expires within five minutes. Runs in its
 * own transaction holding the row lock, so two requests at once refresh only once (RingCentral refresh tokens are
 * single use), and a failed refresh is recorded even though the caller's own work then fails.
 */
export async function userAccessToken(q: Queryable, providerKey: string): Promise<string> {
  const ctx = await contextOf(q);
  const out = await withTenant(ctx, async (tq): Promise<Refreshed> => {
    const row = (await tq.query<Row>(`select ${COLS} from integrations.user_connections where user_id = $1 and provider_key = $2 for update`, [ctx.userId, providerKey])).rows[0];
    if (!row || row.status === "disconnected" || !row.access_ct) return { error: "Connect your account first" };
    if (row.status === "needs_reconnect") return { error: "Your sign-in expired. Connect your account again." };
    if (!row.expires_at || +row.expires_at - Date.now() > REFRESH_BEFORE_MS) return { token: decryptConnection(row.access_ct, aad(row.tenant_id, row.user_id, providerKey, "access")) };
    return refreshRow(tq, row);
  });
  if ("error" in out) throw new ProviderError(out.kind ?? "auth", out.error);
  return out.token;
}

/**
 * Background work (no one signed in): the access token of a given person's connection, for webhook follow-ups such as
 * fetching a call log. Runs as the platform but only ever reads the one row named by its id.
 */
export async function connectionAccessToken(connectionId: string): Promise<{ token: string; tenantId: string; userId: string }> {
  const out = await asPlatform(async (pq): Promise<Refreshed & { tenantId?: string; userId?: string }> => {
    const row = (await pq.query<Row>(`select ${COLS} from integrations.user_connections where id = $1 for update`, [connectionId])).rows[0];
    if (!row || row.status !== "active" || !row.access_ct) return { error: "Not connected" };
    const base = { tenantId: row.tenant_id, userId: row.user_id };
    if (!row.expires_at || +row.expires_at - Date.now() > REFRESH_BEFORE_MS) return { ...base, token: decryptConnection(row.access_ct, aad(row.tenant_id, row.user_id, row.provider_key, "access")) };
    return { ...base, ...(await refreshRow(pq, row)) };
  });
  if ("error" in out) throw new ProviderError(out.kind ?? "auth", out.error);
  return { token: out.token, tenantId: out.tenantId!, userId: out.userId! };
}

/**
 * Scheduled: refreshes sign-ins whose refresh token is about to lapse, so a rep who hasn't called for a few days stays
 * connected (RingCentral refresh tokens last 7 days). Each row is refreshed in its own transaction.
 */
export async function keepConnectionsAlive(limit = 100): Promise<{ refreshed: number; failed: number }> {
  const due = await asPlatform(async (pq) => (await pq.query<{ id: string }>(`select id from integrations.user_connections
    where status = 'active' and refresh_ct is not null and refresh_expires_at is not null and refresh_expires_at < now() + make_interval(secs => $1)
    order by refresh_expires_at limit $2`, [KEEP_ALIVE_BEFORE_MS / 1000, limit])).rows.map((r) => r.id));
  let refreshed = 0, failed = 0;
  for (const id of due) {
    const r = await asPlatform(async (pq) => {
      const row = (await pq.query<Row>(`select ${COLS} from integrations.user_connections where id = $1 and status = 'active' for update skip locked`, [id])).rows[0];
      return row ? refreshRow(pq, row) : null;
    });
    if (r && "token" in r) refreshed++; else if (r) failed++;
  }
  return { refreshed, failed };
}

const webhookAad = (tenantId: string, userId: string, providerKey: string) => aad(tenantId, userId, providerKey, "webhook");

/**
 * Gives the signed-in person's connection its own webhook address and verification secret, to register with the
 * provider. Only a hash of the address and the encrypted secret are kept.
 */
export async function setupUserWebhook(q: Queryable, providerKey: string): Promise<{ path: string; secret: string }> {
  const ctx = await contextOf(q);
  if (!userAdapter(providerKey).webhook) throw new Error("That provider has no webhooks");
  const token = newToken(), secret = newToken();
  const r = await q.query<{ id: string }>(`update integrations.user_connections set webhook_token_hash = $3, webhook_secret_ct = $4
    where user_id = $1 and provider_key = $2 and status = 'active' returning id`, [ctx.userId, providerKey, hashToken(token), encryptConnection(secret, webhookAad(ctx.tenantId, ctx.userId, providerKey))]);
  if (!r.rows[0]) throw new Error("Connect your account first");
  return { path: `/api/webhooks/${providerKey}/${token}`, secret };
}

/** Webhook receiver: whose connection an address belongs to, and its verification secret. Platform lookup by hash only. */
export async function userWebhookTarget(providerKey: string, token: string): Promise<{ connectionId: string; tenantId: string; userId: string; secret: string;
  externalAccountId: string | null; externalUserId: string | null } | null> {
  return asPlatform(async (pq) => {
    const c = (await pq.query<{ id: string; tenant_id: string; user_id: string; webhook_secret_ct: string | null; status: string; external_account_id: string | null; external_user_id: string | null }>(
      `select id, tenant_id, user_id, webhook_secret_ct, status, external_account_id, external_user_id from integrations.user_connections
       where webhook_token_hash = $1 and provider_key = $2`, [hashToken(token), providerKey])).rows[0];
    if (!c || c.status !== "active" || !c.webhook_secret_ct) return null;
    return { connectionId: c.id, tenantId: c.tenant_id, userId: c.user_id, secret: decryptConnection(c.webhook_secret_ct, webhookAad(c.tenant_id, c.user_id, providerKey)),
      externalAccountId: c.external_account_id, externalUserId: c.external_user_id };
  });
}

/** Background version of setupUserWebhook for one connection (e.g. re-creating a lapsed subscription). Platform, by id. */
export async function setupUserWebhookFor(connectionId: string): Promise<{ path: string; secret: string } | null> {
  return asPlatform(async (pq) => {
    const c = (await pq.query<{ tenant_id: string; user_id: string; provider_key: string }>("select tenant_id, user_id, provider_key from integrations.user_connections where id = $1 and status = 'active'", [connectionId])).rows[0];
    if (!c) return null;
    const token = newToken(), secret = newToken();
    await pq.query("update integrations.user_connections set webhook_token_hash = $2, webhook_secret_ct = $3 where id = $1",
      [connectionId, hashToken(token), encryptConnection(secret, webhookAad(c.tenant_id, c.user_id, c.provider_key))]);
    return { path: `/api/webhooks/${c.provider_key}/${token}`, secret };
  });
}
