/**
 * The business's company email account: the owner (with their IT admin) connects the company's Google Workspace or
 * Microsoft 365 once, and from then on every person's CRM email goes out from their own work address through it, with
 * no per-person sign-in. A person's own mailbox (mailbox.ts), when they connected one, still wins.
 *
 * How each is connected (provider facts in adapters/company-mail.ts):
 *  - Microsoft 365: a Microsoft 365 admin signs in with their work account (proves the organisation id, tid, and their
 *    admin role), then approves the app for the whole organisation on Microsoft's admin-consent page. We check the approval took effect by
 *    fetching an app-only token for that tid, then the connection is active.
 *  - Google Workspace: a Workspace admin signs in (proves the domain, hd, and that they're an admin), then adds our
 *    service account's client id with the gmail.send scope in Google Admin → Domain-wide delegation. "Check access" mints
 *    a token for the admin's own address; when Google accepts it the connection is active.
 *
 * Security (ASVS L2 V1.4, V3, V4, V8, V51):
 *  - Only the owner (integrations.connect), on the server at every step. Row-level security also limits writes to the
 *    owner (restrictive policies), and staff only see it in an owner-approved support session.
 *  - State, PKCE verifier and (for Microsoft) the proven tid live in an encrypted __Host- cookie bound to the business,
 *    the owner, the provider, the step and a ten-minute expiry. The tid and domain only ever come from the id_token in
 *    the provider's own token answer, never from the browser.
 *  - One organisation or Google domain belongs to one business across the platform (unique index), so no business can
 *    connect, or send as, another company's people. A person only sends as their own sign-in address, and for Google
 *    only when that address is on the connected domain; Microsoft's Graph refuses addresses outside the organisation.
 *  - No token is stored. Sending tokens live in memory for under an hour. Connect, check and disconnect are audited in
 *    the same transaction; a refusal while sending marks the connection "needs reconnect" and audits it.
 */
import "server-only";
import { createHash, randomBytes } from "node:crypto";
import type { Queryable } from "@/shared/db/client";
import { audit } from "@/shared/security/audit";
import { decryptConnection, encryptConnection } from "@/shared/security/crypto";
import { publish } from "@/shared/events/outbox";
import { assertCan, type Actor } from "@/modules/identity/permissions";
import { userEmail, verifiedSendAddress } from "@/modules/identity/directory";
import { getAdapter, getCatalogHttp, isSwitchedOn, oauthClient } from "./catalog";
import { ProviderError } from "./errors";
import { asPlatform } from "./runtime";
import { GOOGLE_CALENDAR_KEY, GOOGLE_CLIENT_ID_ENV } from "./adapters/google-calendar";
import { MICROSOFT_CALENDAR_KEY, MICROSOFT_CLIENT_ID_ENV } from "./adapters/microsoft-calendar";
import { appOnlyToken } from "./adapters/outlook-mail";
import {
  GMAIL_SEND_SCOPE, GOOGLE_WORKSPACE_MAIL_KEY, MICROSOFT_365_MAIL_KEY, domainOf, googleCompanyAuthorizeUrl, googleCompanyExchange, googleDelegatedToken,
  googleIsWorkspaceAdmin, isDomain, isTenantId, microsoftAdminConsentUrl, microsoftAppToken, microsoftCompanyAuthorizeUrl, microsoftCompanyExchange,
  serviceAccount, serviceAccountClientId,
} from "./adapters/company-mail";

/** The adapters that can serve company mail. */
export const COMPANY_MAIL_KEYS = [GOOGLE_WORKSPACE_MAIL_KEY, MICROSOFT_365_MAIL_KEY] as const;
/** A company mail account a business can connect once: Google Workspace or Microsoft 365. */
export type CompanyMailKey = (typeof COMPANY_MAIL_KEYS)[number];
/** True for a company mail provider key. */
export const isCompanyMailKey = (k: string): k is CompanyMailKey => (COMPANY_MAIL_KEYS as readonly string[]).includes(k);
/**
 * Cookie that carries the company sign-in attempt (state and verifier) between the start and the callback. __Host-
 * so it can't be set by a subdomain.
 */
export const COMPANY_OAUTH_COOKIE = "__Host-pl_company_oauth";
/** How long a company sign-in attempt stays valid (10 minutes), to limit replay of an old callback. */
export const COMPANY_STATE_TTL_MS = 600_000;
const LABEL: Record<CompanyMailKey, string> = { GoogleWorkspaceMail: "Google Workspace", Microsoft365Mail: "Microsoft 365" };
const CLIENT: Record<CompanyMailKey, { vaultKey: string; idEnv: string }> = {
  GoogleWorkspaceMail: { vaultKey: GOOGLE_CALENDAR_KEY, idEnv: GOOGLE_CLIENT_ID_ENV },
  Microsoft365Mail: { vaultKey: MICROSOFT_CALENDAR_KEY, idEnv: MICROSOFT_CLIENT_ID_ENV },
};
const http = () => getCatalogHttp();
const b64url = (b: Buffer) => b.toString("base64url");
const cookieAad = (key: string) => `company-mail-state:${key}`;
const client = (key: CompanyMailKey) => oauthClient(CLIENT[key].vaultKey, CLIENT[key].idEnv);
const timeout = (ms: number) => { const ac = new AbortController(); const t = setTimeout(() => ac.abort(), ms); return { signal: ac.signal, done: () => clearTimeout(t) }; };

/** Why connecting failed, as ?company_error= codes the owner's page explains. */
export type CompanyConnectError = "denied" | "expired" | "mismatch" | "personal" | "not_admin" | "taken" | "failed" | "unavailable";
/** One company mail provider, for the owner's choice list. */
export type CompanyMailChoice = { key: CompanyMailKey; label: string };
/** What the owner's company mail card shows: off, waiting for the admin's consent, or connected with its domain. */
export type CompanyMail =
  | { state: "off" }
  | { state: "not_connected"; choices: CompanyMailChoice[] }
  | { state: "pending" | "active" | "needs_reconnect"; key: CompanyMailKey; label: string; directory: string; connectedAt: Date; checkedAt: Date | null;
      /** Google only: what the Workspace admin pastes in Google Admin → Security → API controls → Domain-wide delegation. */
      google: { clientId: string | null; scope: string } | null; lastError: string | null; choices: CompanyMailChoice[] };

/** The company accounts an owner can connect now: switched on, the app's client id set, and (Google) the service account set. */
export function companyMailChoices(): CompanyMailChoice[] {
  return COMPANY_MAIL_KEYS.filter((k) => {
    const def = getAdapter(k);
    return !!def && isSwitchedOn(def) && !!process.env[CLIENT[k].idEnv] && (k !== GOOGLE_WORKSPACE_MAIL_KEY || !!serviceAccount());
  }).map((k) => ({ key: k, label: LABEL[k] }));
}

/** The callback URL registered with Google and Microsoft for the company connect. */
export function companyRedirectUri(key: string, appUrl = process.env.APP_URL ?? ""): string {
  return `${appUrl.replace(/\/$/, "")}/api/company-mail/${encodeURIComponent(key)}/callback`;
}

type Row = { provider_key: CompanyMailKey; directory: string; status: "pending" | "active" | "needs_reconnect"; connected_at: Date; checked_at: Date | null; last_error: string | null };
async function row(q: Queryable): Promise<Row | null> {
  return (await q.query<Row>("select provider_key, directory, status, connected_at, checked_at, last_error from integrations.company_mail where tenant_id = app.current_tenant()")).rows[0] ?? null;
}

/** The business's company email account for the owner's page and the person's mailbox card. Never a secret. */
export async function companyMail(q: Queryable): Promise<CompanyMail> {
  const choices = companyMailChoices();
  const r = await row(q);
  if (!r) return choices.length ? { state: "not_connected", choices } : { state: "off" };
  return { state: r.status, key: r.provider_key, label: LABEL[r.provider_key], directory: r.directory, connectedAt: r.connected_at, checkedAt: r.checked_at, lastError: r.last_error,
    google: r.provider_key === GOOGLE_WORKSPACE_MAIL_KEY ? { clientId: serviceAccountClientId(), scope: GMAIL_SEND_SCOPE } : null, choices };
}

// ---------- Connecting (owner) ----------

type State = { s: string; v: string; t: string; u: string; p: CompanyMailKey; step: "sign_in" | "consent"; d?: string; exp: number };

function newState(actor: Actor, key: CompanyMailKey, step: State["step"], d: string | undefined, now: number): { st: State; challenge: string; cookie: string } {
  const verifier = b64url(randomBytes(48));
  const st: State = { s: b64url(randomBytes(24)), v: verifier, t: actor.tenantId!, u: actor.userId, p: key, step, d, exp: now + COMPANY_STATE_TTL_MS };
  return { st, challenge: b64url(createHash("sha256").update(verifier).digest()), cookie: encryptConnection(JSON.stringify(st), cookieAad(key)) };
}

/** Reads the remembered attempt; null when missing, tampered with, for another provider or expired. */
export function readCompanyState(cookie: string | undefined, key: string, now = Date.now()): State | null {
  if (!cookie || !isCompanyMailKey(key)) return null;
  try {
    const st = JSON.parse(decryptConnection(cookie, cookieAad(key))) as State;
    return st.p === key && st.exp > now ? st : null;
  } catch { return null; }
}

/** Owner: the provider's sign-in page and the cookie that remembers this attempt. */
export async function startCompanyConnect(actor: Actor, key: string, now = Date.now()): Promise<{ url: string; cookie: string }> {
  assertCan(actor, "integrations.connect", { tenantId: actor.tenantId });
  if (!isCompanyMailKey(key) || !companyMailChoices().some((c) => c.key === key)) throw new ProviderError("auth", "That company account isn't switched on yet");
  const { st, challenge, cookie } = newState(actor, key, "sign_in", undefined, now);
  const p = { clientId: process.env[CLIENT[key].idEnv]!, state: st.s, codeChallenge: challenge, redirectUri: companyRedirectUri(key) };
  return { url: key === GOOGLE_WORKSPACE_MAIL_KEY ? googleCompanyAuthorizeUrl(p) : microsoftCompanyAuthorizeUrl(p), cookie };
}

/** Whether another business already connected this organisation or domain (only a yes/no crosses businesses). */
async function takenElsewhere(key: CompanyMailKey, directory: string, tenantId: string): Promise<boolean> {
  return asPlatform(async (pq) => !!(await pq.query("select 1 from integrations.company_mail where provider_key = $1 and directory = $2 and tenant_id <> $3",
    [key, directory, tenantId])).rowCount);
}

/** Saves the business's company account (replacing any earlier one) and audits it, in the owner's transaction. */
async function claim(q: Queryable, actor: Actor, key: CompanyMailKey, directory: string, status: "pending" | "active"): Promise<"ok" | "taken"> {
  try {
    await q.query("savepoint company_claim");
    await q.query(`insert into integrations.company_mail(tenant_id, provider_key, directory, status, connected_by, checked_at) values (app.current_tenant(), $1, $2, $3, app.current_user_id(), now())
      on conflict (tenant_id) do update set provider_key = excluded.provider_key, directory = excluded.directory, status = excluded.status, connected_by = excluded.connected_by,
        connected_at = now(), checked_at = now(), last_error = null`, [key, directory, status]);
    await q.query("release savepoint company_claim");
  } catch (e) {
    if ((e as { code?: string }).code !== "23505") throw e;
    await q.query("rollback to savepoint company_claim");
    return "taken";
  }
  forget();
  await audit(q, { action: "company_mail.connected", targetType: "tenant", targetId: actor.tenantId!, metadata: { providerKey: key, status, directory } });
  await publish(q, { type: "integration.connected", payload: { providerKey: key } });
  return "ok";
}

/**
 * The result of the company sign-in callback: connected (or pending admin consent), one more sign-in step, or a
 * plain error.
 */
export type CompanyFinish = { ok: true; status: "pending" | "active" } | { ok: true; next: { url: string; cookie: string } } | { ok: false; error: CompanyConnectError };

/**
 * The provider sent the owner back. Sign-in step: swap the code server-side, prove the organisation (and, for Google,
 * that they're an admin). Microsoft then goes on to admin consent for that organisation (`next`); Google is saved as
 * pending, or active at once when the domain already delegated. Consent step (Microsoft): checks the approval by
 * fetching an app-only token for the proven organisation. `q` is the owner's own business transaction.
 */
export async function finishCompanyConnect(q: Queryable, actor: Actor, key: string,
  p: { code: string | null; state: string | null; error: string | null; tenant: string | null; adminConsent: string | null; cookie: string | undefined }, now = Date.now()): Promise<CompanyFinish> {
  assertCan(actor, "integrations.connect", { tenantId: actor.tenantId });
  const st = readCompanyState(p.cookie, key, now);
  if (!st || !isCompanyMailKey(key)) return { ok: false, error: "expired" };
  if (!p.state || p.state !== st.s || st.u !== actor.userId || st.t !== actor.tenantId) return { ok: false, error: "mismatch" };
  if (p.error) return { ok: false, error: "denied" };
  const t = timeout(15_000);
  try {
    if (st.step === "consent") {
      // Microsoft's answer names the organisation that approved; it must be the one the owner proved at sign-in.
      if (!st.d || !isTenantId(st.d) || (p.tenant && p.tenant.toLowerCase() !== st.d) || (p.adminConsent ?? "").toLowerCase() !== "true") return { ok: false, error: "denied" };
      if (await takenElsewhere(key, st.d, actor.tenantId!)) return { ok: false, error: "taken" };
      let active = true;
      try { await microsoftAppToken(http(), await client(key), st.d, t.signal); } catch (e) { if (!(e instanceof ProviderError) || e.kind !== "auth") throw e; active = false; }
      return (await claim(q, actor, key, st.d, active ? "active" : "pending")) === "taken" ? { ok: false, error: "taken" } : { ok: true, status: active ? "active" : "pending" };
    }
    if (!p.code) return { ok: false, error: "denied" };
    const c = await client(key);
    const ex = { code: p.code.slice(0, 4000), verifier: st.v, redirectUri: companyRedirectUri(key) };
    if (key === MICROSOFT_365_MAIL_KEY) {
      const who = await microsoftCompanyExchange(http(), c, ex, t.signal);
      if (!who.isAdmin) return { ok: false, error: "not_admin" };
      if (await takenElsewhere(key, who.directory, actor.tenantId!)) return { ok: false, error: "taken" };
      const next = newState(actor, key, "consent", who.directory, now);
      return { ok: true, next: { url: microsoftAdminConsentUrl({ clientId: c.clientId, tenantId: who.directory, state: next.st.s, redirectUri: companyRedirectUri(key) }), cookie: next.cookie } };
    }
    const who = await googleCompanyExchange(http(), c, ex, t.signal);
    if (!(await googleIsWorkspaceAdmin(http(), who.accessToken, who.email, t.signal))) return { ok: false, error: "not_admin" };
    if (await takenElsewhere(key, who.directory, actor.tenantId!)) return { ok: false, error: "taken" };
    let active = true;
    try { await googleDelegatedToken(http(), who.email, t.signal); } catch (e) { if (!(e instanceof ProviderError) || e.kind !== "auth") throw e; active = false; }
    return (await claim(q, actor, key, who.directory, active ? "active" : "pending")) === "taken" ? { ok: false, error: "taken" } : { ok: true, status: active ? "active" : "pending" };
  } catch (e) {
    if (e instanceof ProviderError && e.message === "personal") return { ok: false, error: "personal" };
    if (e instanceof ProviderError && e.kind === "auth" && /not set|No key/i.test(e.message)) return { ok: false, error: "unavailable" };
    if (e instanceof ProviderError) return { ok: false, error: "failed" };
    throw e;
  } finally { t.done(); }
}

/**
 * Owner: checks the company account still works (Google: the domain delegated gmail.send, tried for the owner's own
 * address; Microsoft: the organisation's approval still stands), and records the answer. Audited.
 */
export async function checkCompanyMail(q: Queryable, actor: Actor): Promise<{ ok: true; status: "active" } | { ok: false; error: string }> {
  assertCan(actor, "integrations.connect", { tenantId: actor.tenantId });
  const r = await row(q);
  if (!r) return { ok: false, error: "No company email account is connected." };
  const t = timeout(15_000);
  let error: string | null = null;
  try {
    if (r.provider_key === MICROSOFT_365_MAIL_KEY) await microsoftAppToken(http(), await client(r.provider_key), r.directory, t.signal);
    else {
      const me = await userEmail(q, actor.userId);
      if (!me || domainOf(me) !== r.directory) error = `Sign in to Prove and Launch with your @${r.directory} address to check Google access.`;
      else await googleDelegatedToken(http(), me, t.signal);
    }
  } catch (e) {
    if (!(e instanceof ProviderError)) throw e;
    error = e.kind === "auth"
      ? (r.provider_key === GOOGLE_WORKSPACE_MAIL_KEY ? "Google hasn’t accepted our access yet. Add the client ID and scope in Google Admin, wait a few minutes, then check again."
        : "Microsoft hasn’t approved our access for your organisation. Connect again and approve it as a Microsoft 365 admin.")
      : "Couldn’t reach the provider. Try again in a minute.";
  } finally { t.done(); }
  forget();
  const status = error ? (r.status === "active" ? "needs_reconnect" : r.status) : "active";
  await q.query("update integrations.company_mail set status = $1, checked_at = now(), last_error = $2 where tenant_id = app.current_tenant()", [status, error?.slice(0, 200) ?? null]);
  await audit(q, { action: "company_mail.checked", targetType: "tenant", targetId: actor.tenantId!, metadata: { providerKey: r.provider_key, ok: !error } });
  return error ? { ok: false, error } : { ok: true, status: "active" };
}

/** Owner: disconnects the company account. People with their own mailbox keep it; everyone else stops sending until reconnected. */
export async function disconnectCompanyMail(q: Queryable, actor: Actor): Promise<void> {
  assertCan(actor, "integrations.connect", { tenantId: actor.tenantId });
  const r = (await q.query<{ provider_key: string }>("delete from integrations.company_mail where tenant_id = app.current_tenant() returning provider_key")).rows[0];
  forget();
  if (r) await audit(q, { action: "company_mail.disconnected", targetType: "tenant", targetId: actor.tenantId!, metadata: { providerKey: r.provider_key } });
}

// ---------- Sending as a person (mailbox.ts) ----------

/** In-memory sending tokens, per organisation (Microsoft) or per address (Google). Never stored. */
const cache = new Map<string, { token: string; exp: number }>();
function forget() { cache.clear(); }
async function cached(id: string, mint: () => Promise<{ accessToken: string; expiresAt: Date }>): Promise<string> {
  const hit = cache.get(id);
  if (hit && hit.exp > Date.now() + 120_000) return hit.token;
  const t = await mint();
  if (cache.size > 2000) cache.clear();
  cache.set(id, { token: t.accessToken, exp: +t.expiresAt });
  return t.accessToken;
}

/** Who a person sends as through the company account, or why they can't. */
export type CompanySender = { ok: true; key: CompanyMailKey; label: string; from: string; readsReplies: boolean } | { ok: false; reason: "none" | "not_active" | "off_domain" | "no_email" | "unverified"; label?: string };

/** The signed-in person's company sender: the business's account is active and they have a work address it covers. */
export async function companySender(q: Queryable): Promise<CompanySender> {
  const r = await row(q);
  if (!r) return { ok: false, reason: "none" };
  const def = getAdapter(r.provider_key);
  if (!def || !isSwitchedOn(def)) return { ok: false, reason: "none" };
  if (r.status !== "active") return { ok: false, reason: "not_active", label: LABEL[r.provider_key] };
  const uid = (await q.query<{ u: string | null }>("select app.current_user_id() u")).rows[0]?.u;
  // Only an address the person proved is theirs: one company account covers every mailbox in the company, so a login an
  // owner typed in as someone else's address must never send as them (security review 2026-12-07, M1).
  const from = uid ? (await verifiedSendAddress(q, uid))?.toLowerCase() ?? null : null;
  if (!from || !from.includes("@")) {
    const typed = uid ? await userEmail(q, uid) : null;
    return { ok: false, reason: typed && typed.includes("@") && !typed.endsWith(".invalid") ? "unverified" : "no_email", label: LABEL[r.provider_key] };
  }
  // Google mints a token for any address on the delegated domain, so the address must be on it. Graph itself refuses
  // addresses outside the organisation (and its admin can narrow which mailboxes the app reaches).
  if (r.provider_key === GOOGLE_WORKSPACE_MAIL_KEY && (domainOf(from) !== r.directory || !isDomain(r.directory))) return { ok: false, reason: "off_domain", label: LABEL[r.provider_key] };
  return { ok: true, key: r.provider_key, label: LABEL[r.provider_key], from, readsReplies: r.provider_key === MICROSOFT_365_MAIL_KEY };
}

/** The token for one send or reply check as `from` (already checked by companySender). Throws ProviderError "auth" when refused. */
export async function companyToken(q: Queryable, key: CompanyMailKey, from: string, signal: AbortSignal): Promise<string> {
  const r = await row(q);
  if (!r || r.provider_key !== key || r.status !== "active") throw new ProviderError("auth", "Company account not active");
  if (key === GOOGLE_WORKSPACE_MAIL_KEY) {
    if (domainOf(from) !== r.directory) throw new ProviderError("auth", "Address not on the company domain");
    return cached(`g:${r.directory}:${from}`, () => googleDelegatedToken(http(), from, signal));
  }
  const c = await client(key);
  return appOnlyToken(await cached(`m:${r.directory}`, () => microsoftAppToken(http(), c, r.directory, signal)), from);
}

/** The provider refused the company account while someone was sending: mark it for the owner to reconnect, and audit. */
export async function companyRejected(q: Queryable, key: CompanyMailKey): Promise<void> {
  forget();
  const t = (await q.query<{ t: string | null }>("select app.current_tenant() t")).rows[0]?.t;
  if (!t) return;
  // The person sending may not be the owner, and only the owner may change the row; the platform records the refusal.
  await asPlatform(async (pq) => {
    const r = await pq.query("update integrations.company_mail set status = 'needs_reconnect', checked_at = now(), last_error = $3 where tenant_id = $1 and provider_key = $2 and status = 'active'",
      [t, key, "The provider refused our access while sending."]);
    if (r.rowCount) await audit(pq, { action: "company_mail.refused", tenantId: t, targetType: "tenant", targetId: t, metadata: { providerKey: key } });
  });
}
