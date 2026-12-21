/**
 * "Sign in with <partner>" on Console → Integrations: the super admin connects the platform's own partner account by
 * signing in (OAuth 2 authorization code, PKCE S256 where the partner supports it) instead of pasting an API key.
 *
 * Security (ASVS L2 V3, V6, V8, V51):
 *  - Only the super admin (integrations.manage), checked on the server at the start, at the callback and on sign-out.
 *  - The state, PKCE verifier and audit reason live in an encrypted, HttpOnly, SameSite=Lax, __Host- cookie bound to the
 *    super admin, the partner and a ten-minute expiry, so a callback can't be replayed or completed by someone else.
 *  - The code is swapped server-side with the client secret (a Worker secret). Tokens are encrypted with the vault key,
 *    bound to the partner and column, and never returned, logged or audited. Pages only ever see a summary.
 *  - Refreshes run under a row lock (one refresh at a time); a refresh the partner refuses marks the sign-in "needs
 *    reconnect", audits it and raises the console event; an outage leaves it signed in and fails only that call.
 *  - Every sign-in, sign-out, check and expiry writes the audit log in the same transaction.
 *  - The partner's name appears only on the console (super admin). Businesses keep seeing our own product names.
 */
import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { Queryable } from "@/shared/db/client";
import { SYSTEM_USER_ID, withPlatform } from "@/shared/db/tenant";
import { audit } from "@/shared/security/audit";
import { decryptConnection, decryptVaultBound, encryptConnection, encryptVaultBound } from "@/shared/security/crypto";
import { publish } from "@/shared/events/outbox";
import { assertCan, type Actor } from "@/modules/identity/permissions";
import { ProviderError } from "./errors";
import { getAdapter, getCatalogHttp } from "./catalog";
import type { Http } from "./adapters/apollo";
import {
  PLATFORM_SIGN_IN, authorizeUrl, exchangeCode, refreshTokens, requestedScopes, revokeToken, signInClient,
  type PlatformSignInSpec, type SignInTokens,
} from "./adapters/platform-sign-in";

/** Cookie for the console's "Sign in with <partner>" attempt, encrypted and bound to the super admin. */
export const CONSOLE_OAUTH_COOKIE = "__Host-pl_console_oauth";
/** How long a sign-in attempt may take before its state expires. */
export const SIGN_IN_TTL_MS = 600_000;
/** Refresh when the access token has less than this left. */
export const REFRESH_BEFORE_MS = 300_000;
/** The scheduled job renews a sign-in not refreshed for this long, so refresh tokens with a sliding expiry never lapse. */
export const KEEP_ALIVE_MS = 7 * 86_400_000;
/** Why a sign-in didn't finish. */
export type SignInError = "denied" | "expired" | "mismatch" | "scopes" | "failed" | "unavailable";

/** Who did it, for the audit log. */
export type Meta = { ip: string; userAgent: string };
const Reason = z.string().trim().min(1, "Add a short reason. It’s saved in the audit log.").max(500);

const b64url = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const cookieAad = (providerKey: string) => `console-oauth-state:${providerKey}`;
const tokenAad = (providerKey: string, column: "access" | "refresh") => `platform-sign-in:${providerKey}:${column}`;
// Redirects are never followed: the token, refresh and revoke calls carry the client secret and a code or token, and a
// 307/308 would send that body on to wherever the redirect points (security review 2026-12-07, L1).
const http = (): Http => getCatalogHttp() ?? ((u, i) => fetch(u, { ...i, redirect: "manual" }) as never);
/** A network call to the partner gets at most this long. */
const CALL_MS = 10_000;
async function withDeadline<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), CALL_MS);
  try { return await fn(ac.signal); } finally { clearTimeout(timer); }
}

/** The sign-in a partner offers, when its adapter is registered here. null = key only (copy and paste). */
export function signInSpec(providerKey: string): PlatformSignInSpec | null {
  return Object.hasOwn(PLATFORM_SIGN_IN, providerKey) && getAdapter(providerKey)?.ownership === "platform" ? PLATFORM_SIGN_IN[providerKey] : null;
}

/** The callback address to register with the partner. */
export function signInRedirectUri(providerKey: string, appUrl = process.env.APP_URL ?? ""): string {
  return `${appUrl.replace(/\/$/, "")}/api/console/oauth/${encodeURIComponent(providerKey)}/callback`;
}

type State = { s: string; v: string; u: string; p: string; r: string; exp: number };

/**
 * Builds the partner's sign-in address and the cookie that remembers this attempt. The reason the super admin typed goes
 * into the encrypted cookie and lands in the audit log when the sign-in finishes.
 */
export function startPlatformSignIn(actor: Actor, providerKey: string, reason: string, now = Date.now()): { url: string; cookie: string } {
  assertCan(actor, "integrations.manage");
  const why = Reason.parse(reason);
  const spec = signInSpec(providerKey);
  if (!spec) throw new ProviderError("unsupported", "That partner has no sign-in");
  const client = signInClient(spec);
  if (!client) throw new ProviderError("unsupported", `${spec.clientIdEnv} and ${spec.clientSecretEnv} aren’t set`);
  if (!/^https:\/\//.test(process.env.APP_URL ?? "")) throw new ProviderError("unsupported", "APP_URL must be the https address of the app");
  const verifier = b64url(randomBytes(48));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const state = b64url(randomBytes(24));
  const st: State = { s: state, v: verifier, u: actor.userId, p: providerKey, r: why, exp: now + SIGN_IN_TTL_MS };
  return {
    url: authorizeUrl(spec, { clientId: client.clientId, state, codeChallenge: challenge, redirectUri: signInRedirectUri(providerKey) }),
    cookie: encryptConnection(JSON.stringify(st), cookieAad(providerKey)),
  };
}

/** Reads the remembered attempt; null when missing, tampered with, for another partner or expired. */
export function readSignInState(cookie: string | undefined, providerKey: string, now = Date.now()): State | null {
  if (!cookie) return null;
  try {
    const st = JSON.parse(decryptConnection(cookie, cookieAad(providerKey))) as State;
    return st.p === providerKey && st.exp > now ? st : null;
  } catch { return null; }
}

/** What the console may know about a partner's sign-in. Never a token. */
export type SignInSummary = {
  providerKey: string; status: "active" | "needs_reconnect" | "signed_out"; accountLabel: string; scopes: string[];
  connectedAt: Date; expiresAt: Date | null; refreshExpiresAt: Date | null; check: { ok: boolean; note: string; at: Date } | null;
};
type Row = { id: string; provider_key: string; account_label: string; access_ct: string; refresh_ct: string | null; expires_at: Date | null; refresh_expires_at: Date | null;
  scopes: string[]; status: SignInSummary["status"]; connected_at: Date; refreshed_at: Date | null; checked_at: Date | null; check_ok: boolean | null; check_note: string | null };
const COLS = "id, provider_key, account_label, access_ct, refresh_ct, expires_at, refresh_expires_at, scopes, status, connected_at, refreshed_at, checked_at, check_ok, check_note";
const summary = (r: Row): SignInSummary => ({ providerKey: r.provider_key, status: r.status, accountLabel: r.account_label, scopes: r.scopes, connectedAt: r.connected_at,
  expiresAt: r.expires_at, refreshExpiresAt: r.refresh_expires_at, check: r.checked_at && r.check_ok !== null ? { ok: r.check_ok, note: r.check_note ?? "", at: r.checked_at } : null });

/** Every partner sign-in, for the console (platform transaction). */
export async function platformSignIns(q: Queryable): Promise<Map<string, SignInSummary>> {
  return new Map((await q.query<Row>(`select ${COLS} from integrations.platform_connections`)).rows.map((r) => [r.provider_key, summary(r)]));
}

/** The result of finishing a sign-in, and the partner it was for. */
export type FinishSignIn = { ok: true; name: string } | { ok: false; error: SignInError };

/**
 * The partner sent the super admin back. Checks the state against the cookie and the signed-in super admin, swaps the
 * code (outside any transaction: a partner call must not hold a database connection), refuses a sign-in missing a
 * required scope, then stores the tokens encrypted and audits it.
 */
export async function finishPlatformSignIn(actor: Actor, meta: Meta, providerKey: string,
  p: { code: string | null; state: string | null; error: string | null; cookie: string | undefined }, now = Date.now()): Promise<FinishSignIn> {
  assertCan(actor, "integrations.manage");
  const st = readSignInState(p.cookie, providerKey, now);
  if (!st) return { ok: false, error: "expired" };
  if (!p.state || p.state.length > 200 || p.state !== st.s || st.u !== actor.userId) return { ok: false, error: "mismatch" };
  if (p.error || !p.code || p.code.length > 2048) return { ok: false, error: "denied" };
  const spec = signInSpec(providerKey);
  const client = spec ? signInClient(spec) : null;
  if (!spec || !client) return { ok: false, error: "unavailable" };
  let t: SignInTokens;
  try {
    t = await withDeadline((signal) => exchangeCode(spec, http(), client, { code: p.code!, verifier: st.v, redirectUri: signInRedirectUri(providerKey) }, signal, now));
  } catch { return { ok: false, error: "failed" }; }
  const granted = t.scopes ?? requestedScopes(spec);
  if (t.scopes && spec.requiredScopes.some((s) => !t.scopes!.includes(s))) {
    // Don't keep a grant we won't use: end it at the partner, best effort.
    await withDeadline((signal) => revokeToken(spec, http(), client, t.refreshToken ?? t.accessToken, signal)).catch(() => undefined);
    return { ok: false, error: "scopes" };
  }
  await withPlatform({ userId: actor.userId }, async (q) => {
    const r = await q.query<{ id: string; was: string | null }>(`insert into integrations.platform_connections as c
        (provider_key, account_label, access_ct, refresh_ct, expires_at, refresh_expires_at, scopes, status, connected_by, connected_at, refreshed_at, checked_at, check_ok, check_note)
      values ($1, $2, $3, $4, $5, $6, $7, 'active', $8, now(), now(), now(), true, $9)
      on conflict (provider_key) do update set account_label = excluded.account_label, access_ct = excluded.access_ct, refresh_ct = excluded.refresh_ct,
        expires_at = excluded.expires_at, refresh_expires_at = excluded.refresh_expires_at, scopes = excluded.scopes, status = 'active',
        connected_by = excluded.connected_by, connected_at = now(), refreshed_at = now(), checked_at = now(), check_ok = true, check_note = excluded.check_note
      returning id, (select status from integrations.platform_connections where provider_key = $1) was`,
      [providerKey, `${spec.name} account`, encryptVaultBound(t.accessToken, tokenAad(providerKey, "access")),
        t.refreshToken ? encryptVaultBound(t.refreshToken, tokenAad(providerKey, "refresh")) : null, t.expiresAt, t.refreshExpiresAt, granted.slice(0, 50), actor.userId,
        `Signed in with ${spec.name}`]);
    await audit(q, { action: "partner.signed_in", tenantId: null, reason: st.r, ip: meta.ip, userAgent: meta.userAgent, targetType: "platform_connection", targetId: r.rows[0].id,
      metadata: { field: spec.name, before: r.rows[0].was === "active" ? "Signed in" : "—", after: "Signed in", scopes: granted.slice(0, 50), label: `Signed in with ${spec.name}` } });
    await publish(q, { type: "integration.connected", tenantId: null, payload: { providerKey } });
  });
  return { ok: true, name: spec.name };
}

/**
 * Signs the platform out of a partner: ends the grant at the partner (best effort, before the transaction), then wipes
 * the ciphertext (not just a flag) and audits it. Any pasted key takes over again.
 */
export async function signOutPlatform(actor: Actor, meta: Meta, providerKey: string, reason: string): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  assertCan(actor, "integrations.manage");
  const why = Reason.safeParse(reason);
  if (!why.success) return { ok: false, error: why.error.issues[0]?.message ?? "Add a short reason." };
  const spec = signInSpec(providerKey);
  if (!spec) return { ok: false, error: "That partner has no sign-in." };
  const row = await withPlatform({ userId: actor.userId }, async (q) => (await q.query<Row>(`select ${COLS} from integrations.platform_connections where provider_key = $1`, [providerKey])).rows[0]);
  if (!row || row.status === "signed_out") return { ok: false, error: `${spec.name} isn’t signed in.` };
  const client = signInClient(spec);
  const token = row.refresh_ct ? decryptVaultBound(row.refresh_ct, tokenAad(providerKey, "refresh")) : row.access_ct ? decryptVaultBound(row.access_ct, tokenAad(providerKey, "access")) : "";
  if (client && token) await withDeadline((signal) => revokeToken(spec, http(), client, token, signal)).catch(() => undefined);
  await withPlatform({ userId: actor.userId }, async (q) => {
    await q.query(`update integrations.platform_connections set access_ct = '', refresh_ct = null, expires_at = null, refresh_expires_at = null, status = 'signed_out',
      checked_at = null, check_ok = null, check_note = null where id = $1`, [row.id]);
    await audit(q, { action: "partner.signed_out", tenantId: null, reason: why.data, ip: meta.ip, userAgent: meta.userAgent, targetType: "platform_connection", targetId: row.id,
      metadata: { field: spec.name, before: row.status === "active" ? "Signed in" : "Needs sign-in", after: "Signed out", label: `Signed out of ${spec.name}` } });
    await publish(q, { type: "integration.disconnected", tenantId: null, payload: { providerKey } });
  });
  return { ok: true, message: `Signed out of ${spec.name}` };
}

/** Refreshes one locked row; records the outcome. A refusal needs the super admin to sign in again; an outage doesn't. */
async function refreshRow(q: Queryable, row: Row, spec: PlatformSignInSpec, now: number): Promise<{ token: string } | { error: string; kind: ProviderError["kind"] }> {
  const client = signInClient(spec);
  try {
    if (!client) throw new ProviderError("auth", `${spec.clientIdEnv} and ${spec.clientSecretEnv} aren’t set`);
    if (!row.refresh_ct) throw new ProviderError("auth", "The partner gave no refresh token");
    const next = await withDeadline((signal) => refreshTokens(spec, http(), client, decryptVaultBound(row.refresh_ct!, tokenAad(row.provider_key, "refresh")), signal, now));
    await q.query(`update integrations.platform_connections set access_ct = $2, refresh_ct = coalesce($3, refresh_ct), expires_at = $4,
        refresh_expires_at = coalesce($5, refresh_expires_at), refreshed_at = now(), checked_at = now(), check_ok = true, check_note = $6 where id = $1`,
      [row.id, encryptVaultBound(next.accessToken, tokenAad(row.provider_key, "access")),
        next.refreshToken ? encryptVaultBound(next.refreshToken, tokenAad(row.provider_key, "refresh")) : null, next.expiresAt, next.refreshExpiresAt,
        `Sign-in works · ${spec.name} renewed it`]);
    return { token: next.accessToken };
  } catch (e) {
    const kind = e instanceof ProviderError ? e.kind : "auth";
    const refused = kind === "auth" || kind === "bad_request";
    if (!refused) {
      await q.query("update integrations.platform_connections set checked_at = now(), check_ok = false, check_note = $2 where id = $1",
        [row.id, `Couldn’t reach ${spec.name} to renew the sign-in. It’s tried again on the next call.`]);
      return { error: `${spec.name} didn’t answer. Try again shortly.`, kind };
    }
    await q.query("update integrations.platform_connections set status = 'needs_reconnect', checked_at = now(), check_ok = false, check_note = $2 where id = $1",
      [row.id, `${spec.name} refused to renew the sign-in. Sign in again.`]);
    await audit(q, { action: "partner.sign_in_expired", tenantId: null, targetType: "platform_connection", targetId: row.id,
      metadata: { field: spec.name, before: "Signed in", after: "Needs sign-in", label: `${spec.name} sign-in expired` } });
    await publish(q, { type: "integration.connection_expired", tenantId: null, payload: { providerKey: row.provider_key } });
    return { error: `The ${spec.name} sign-in expired. Sign in again on the console.`, kind: "auth" };
  }
}

/**
 * The platform's access token for a partner from its sign-in, refreshed first when it expires within five minutes.
 * null when there is no working sign-in (the caller then uses the pasted key, if any). Runs in its own transaction
 * holding the row lock, so concurrent calls refresh once and the outcome sticks even if the caller's own work fails.
 */
export async function platformToken(providerKey: string, now = Date.now()): Promise<string | null> {
  const spec = signInSpec(providerKey);
  if (!spec) return null;
  const out = await withPlatform({ userId: SYSTEM_USER_ID }, async (q) => {
    const row = (await q.query<Row>(`select ${COLS} from integrations.platform_connections where provider_key = $1 and status = 'active' and access_ct <> '' for update`, [providerKey])).rows[0];
    if (!row) return null;
    if (!row.expires_at || +row.expires_at - now > REFRESH_BEFORE_MS) return { token: decryptVaultBound(row.access_ct, tokenAad(providerKey, "access")) };
    return refreshRow(q, row, spec, now);
  });
  if (!out) return null;
  if ("error" in out) throw new ProviderError(out.kind, out.error);
  return out.token;
}

/** Whether a partner's sign-in is active (it, not the pasted key, carries the partner's calls). */
export async function hasActiveSignIn(q: Queryable, providerKey: string): Promise<boolean> {
  return !!(await q.query("select 1 from integrations.platform_connections where provider_key = $1 and status = 'active' and access_ct <> ''", [providerKey])).rows[0];
}

/**
 * The console's "Check sign-in": asks the partner to renew the sign-in now (free; proves the grant still works) and
 * records the answer. Audited.
 */
export async function checkPlatformSignIn(actor: Actor, meta: Meta, providerKey: string, now = Date.now()): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  assertCan(actor, "integrations.manage");
  const spec = signInSpec(providerKey);
  if (!spec) return { ok: false, error: "That partner has no sign-in." };
  return withPlatform({ userId: actor.userId }, async (q) => {
    const row = (await q.query<Row>(`select ${COLS} from integrations.platform_connections where provider_key = $1 and status = 'active' and access_ct <> '' for update`, [providerKey])).rows[0];
    if (!row) return { ok: false as const, error: `${spec.name} isn’t signed in. Sign in first.` };
    const r = row.refresh_ct ? await refreshRow(q, row, spec, now) : { token: "" };
    const works = "token" in r;
    await audit(q, { action: "key.checked", tenantId: null, reason: works ? "Checked with the provider" : r.error, ip: meta.ip, userAgent: meta.userAgent,
      targetType: "platform_connection", targetId: row.id, metadata: { field: spec.name, before: "—", after: works ? "Works" : "Refused" } });
    if (!row.refresh_ct) return { ok: true as const, message: `${spec.name} gave no refresh token, so the sign-in is used until it ends.` };
    return works ? { ok: true as const, message: `${spec.name} sign-in works.` } : { ok: false as const, error: r.error };
  });
}

/**
 * Scheduled: renews every active sign-in not refreshed for a week, so refresh tokens that expire some days after they
 * were last used (Resend: 60 days) never lapse while platform email is quiet. Each partner in its own transaction.
 */
export async function renewPlatformSignIns(now = Date.now()): Promise<{ renewed: number; failed: number }> {
  let renewed = 0, failed = 0;
  const due = await withPlatform({ userId: SYSTEM_USER_ID }, async (q) => (await q.query<{ provider_key: string }>(
    `select provider_key from integrations.platform_connections where status = 'active' and refresh_ct is not null and coalesce(refreshed_at, connected_at) < $1`,
    [new Date(now - KEEP_ALIVE_MS)])).rows.map((r) => r.provider_key));
  for (const key of due) {
    const spec = signInSpec(key);
    if (!spec) continue;
    const r = await withPlatform({ userId: SYSTEM_USER_ID }, async (q) => {
      const row = (await q.query<Row>(`select ${COLS} from integrations.platform_connections where provider_key = $1 and status = 'active' for update skip locked`, [key])).rows[0];
      return row ? refreshRow(q, row, spec, now) : null;
    });
    if (r && "token" in r) renewed++; else if (r) failed++;
  }
  return { renewed, failed };
}
