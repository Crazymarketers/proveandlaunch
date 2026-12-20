/**
 * Accounts a business connects itself (their calendar, phone system or email sequencer): OAuth tokens stored per
 * business, encrypted with CONNECTIONS_ENCRYPTION_KEY and bound to that business and provider, refreshed here on the
 * server. Nothing in this file returns a token to a caller that could hand it to a page: summaries carry no secrets,
 * and accessToken() is only used by the integrations call path when it calls the provider.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";
import { withTenant, type TenantContext } from "@/shared/db/tenant";
import { audit } from "@/shared/security/audit";
import { decryptConnection, encryptConnection } from "@/shared/security/crypto";
import { publish } from "@/shared/events/outbox";
import { assertCan, BUSINESS_ROLES, type Actor, type BusinessRole } from "@/modules/identity/permissions";
import { getAdapter } from "./catalog";
import { ProviderError, type FailureKind } from "./errors";

/** Where a business's connected account stands. */
export type ConnectionStatus = "active" | "needs_reconnect" | "disconnected";
/** A business's connected account for a provider: label, status, expiry and scopes. Never the tokens. */
export type ConnectionSummary = { id: string; providerKey: string; accountLabel: string; status: ConnectionStatus; expiresAt: Date | null; scopes: string[] };

/** Refresh when the token has less than this left. */
export const REFRESH_BEFORE_MS = 300_000;

const aad = (tenantId: string, providerKey: string, column: "access" | "refresh" | "webhook") => `${tenantId}:${providerKey}:${column}`;

type Row = { id: string; tenant_id: string; provider_key: string; account_label: string; status: ConnectionStatus; expires_at: Date | null; scopes: string[];
  access_ct: string; refresh_ct: string | null };
const summary = (r: Row): ConnectionSummary => ({ id: r.id, providerKey: r.provider_key, accountLabel: r.account_label, status: r.status, expiresAt: r.expires_at, scopes: r.scopes });
const COLS = "id, tenant_id, provider_key, account_label, status, expires_at, scopes, access_ct, refresh_ct";

function tenantAdapter(providerKey: string) {
  const def = getAdapter(providerKey);
  if (!def || def.ownership !== "tenant") throw new Error("That provider doesn't connect to a business's own account");
  return def;
}

/** A connected account to store (tokens are encrypted before storage). */
export type ConnectionInput = { providerKey: string; accountLabel: string; accessToken: string; refreshToken?: string; expiresAt?: Date; scopes: string[] };

/** Stores (or replaces) the business's account for a provider. Owners only; audited in the same transaction. */
export async function saveConnection(q: Queryable, actor: Actor, input: ConnectionInput): Promise<ConnectionSummary> {
  assertCan(actor, "integrations.connect", { tenantId: actor.tenantId });
  const tenantId = actor.tenantId!;
  tenantAdapter(input.providerKey);
  const label = input.accountLabel.trim().slice(0, 120);
  if (!label || !input.accessToken) throw new Error("An account needs a label and an access token");
  const r = await q.query<Row>(`insert into integrations.tenant_connections(tenant_id, provider_key, account_label, access_ct, refresh_ct, expires_at, scopes, created_by, status)
    values ($1,$2,$3,$4,$5,$6,$7,$8,'active')
    on conflict (tenant_id, provider_key) do update set account_label = excluded.account_label, access_ct = excluded.access_ct, refresh_ct = excluded.refresh_ct,
      expires_at = excluded.expires_at, scopes = excluded.scopes, status = 'active', refreshed_at = now()
    returning ${COLS}`,
    [tenantId, input.providerKey, label, encryptConnection(input.accessToken, aad(tenantId, input.providerKey, "access")),
      input.refreshToken ? encryptConnection(input.refreshToken, aad(tenantId, input.providerKey, "refresh")) : null, input.expiresAt ?? null, input.scopes.slice(0, 50), actor.userId]);
  await audit(q, { action: "integration.connected", targetType: "connection", targetId: r.rows[0].id, metadata: { providerKey: input.providerKey, scopes: input.scopes.slice(0, 50) } });
  await publish(q, { type: "integration.connected", payload: { providerKey: input.providerKey } });
  return summary(r.rows[0]);
}

/** This business's connected accounts, without any secret. */
export async function listConnections(q: Queryable): Promise<ConnectionSummary[]> {
  return (await q.query<Row>(`select ${COLS} from integrations.tenant_connections order by provider_key`)).rows.map(summary);
}

/** Forgets the tokens (ciphertext wiped, not just flagged). Owners only; audited. */
export async function disconnect(q: Queryable, actor: Actor, providerKey: string): Promise<void> {
  assertCan(actor, "integrations.connect", { tenantId: actor.tenantId });
  const r = await q.query<{ id: string }>(`update integrations.tenant_connections set access_ct = '', refresh_ct = null, webhook_secret_ct = null, webhook_token_hash = null,
    expires_at = null, status = 'disconnected' where provider_key = $1 returning id`, [providerKey]);
  if (!r.rows[0]) return;
  await audit(q, { action: "integration.disconnected", targetType: "connection", targetId: r.rows[0].id, metadata: { providerKey } });
  await publish(q, { type: "integration.disconnected", payload: { providerKey } });
}

async function contextOf(q: Queryable): Promise<TenantContext> {
  const r = (await q.query<{ t: string | null; u: string | null; r: string | null }>("select app.current_tenant() t, app.current_user_id() u, app.current_role() r")).rows[0];
  if (!r?.t || !r.u) throw new ProviderError("auth", "A business's account needs a business context");
  return { tenantId: r.t, userId: r.u, role: ((BUSINESS_ROLES as readonly string[]).includes(r.r ?? "") ? r.r : "sales") as BusinessRole };
}

/**
 * The business's access token for a provider, refreshed first when it expires within five minutes. Runs in its own
 * transaction holding the row lock, so two requests at once refresh only once, and a failed refresh is recorded
 * (needs reconnect, audit, console event) even though the caller's own work then fails. Only a refresh the provider
 * refuses (or one we can't attempt) needs the owner to reconnect; a timeout or provider outage leaves the account
 * connected and fails this call with a retryable error.
 */
export async function accessToken(q: Queryable, providerKey: string): Promise<string> {
  const ctx = await contextOf(q);
  const out = await withTenant(ctx, async (tq): Promise<{ token: string } | { error: string; kind?: FailureKind }> => {
    const row = (await tq.query<Row>(`select ${COLS} from integrations.tenant_connections where provider_key = $1 for update`, [providerKey])).rows[0];
    if (!row || row.status === "disconnected" || !row.access_ct) return { error: "No connected account" };
    if (row.status === "needs_reconnect") return { error: "The account needs to be connected again" };
    const fresh = !row.expires_at || +row.expires_at - Date.now() > REFRESH_BEFORE_MS;
    if (fresh) return { token: decryptConnection(row.access_ct, aad(row.tenant_id, providerKey, "access")) };
    const oauth = getAdapter(providerKey)?.oauth;
    try {
      if (!oauth || !row.refresh_ct) throw new Error("No refresh token");
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 10_000);
      let next;
      try { next = await oauth.refresh(decryptConnection(row.refresh_ct, aad(row.tenant_id, providerKey, "refresh")), ac.signal); }
      finally { clearTimeout(timer); }
      await tq.query("update integrations.tenant_connections set access_ct = $2, refresh_ct = coalesce($3, refresh_ct), expires_at = $4, refreshed_at = now() where id = $1",
        [row.id, encryptConnection(next.accessToken, aad(row.tenant_id, providerKey, "access")),
          next.refreshToken ? encryptConnection(next.refreshToken, aad(row.tenant_id, providerKey, "refresh")) : null, next.expiresAt]);
      return { token: next.accessToken };
    } catch (e) {
      const refused = !(e instanceof ProviderError) || e.kind === "auth" || e.kind === "bad_request";
      if (!refused) return { error: "The account's provider didn't answer. Try again shortly.", kind: e.kind };
      await tq.query("update integrations.tenant_connections set status = 'needs_reconnect' where id = $1", [row.id]);
      await audit(tq, { action: "integration.connection_expired", targetType: "connection", targetId: row.id, metadata: { providerKey } });
      await publish(tq, { type: "integration.connection_expired", payload: { providerKey } });
      return { error: "The account's sign-in expired. Connect it again." };
    }
  });
  if ("error" in out) throw new ProviderError(out.kind ?? "auth", out.error);
  return out.token;
}

/**
 * The provider refused a business's own key on a real call (not a refresh): the account needs to be connected again.
 * Recorded in its own transaction so it sticks even though the caller's work fails. Audited; the console sees the event.
 */
export async function accountRejected(q: Queryable, providerKey: string): Promise<void> {
  const ctx = await contextOf(q);
  await withTenant(ctx, async (tq) => {
    const r = await tq.query<{ id: string }>("update integrations.tenant_connections set status = 'needs_reconnect' where provider_key = $1 and status = 'active' returning id", [providerKey]);
    if (!r.rows[0]) return;
    await audit(tq, { action: "integration.connection_expired", targetType: "connection", targetId: r.rows[0].id, metadata: { providerKey, why: "key refused" } });
    await publish(tq, { type: "integration.connection_expired", payload: { providerKey } });
  });
}

/** The platform account the super admin lent this business for a provider, if any (its sub-account id, or null for the whole account). */
export async function platformAccess(q: Queryable, providerKey: string): Promise<{ clientId: string | null } | null> {
  const r = (await q.query<{ client_id: string | null }>("select client_id from integrations.outreach_platform_access where provider_key = $1", [providerKey])).rows[0];
  return r ? { clientId: r.client_id } : null;
}

/** Whether this business has a usable account of its own for the provider (active connection). */
export async function hasActiveConnection(q: Queryable, providerKey: string): Promise<boolean> {
  return !!(await q.query("select 1 from integrations.tenant_connections where provider_key = $1 and status = 'active' and access_ct <> ''", [providerKey])).rows[0];
}
