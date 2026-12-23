/**
 * The company's own email account, connected once by the business (owner + their IT admin), so every person's CRM email
 * goes out from their own address through the company's Google Workspace or Microsoft 365. What each provider documents
 * (checked 2026-12-06):
 *
 *  - Microsoft 365: a multi-tenant Entra app (the same app the calendar and personal Outlook use) with the *application*
 *    permissions Mail.Send and Mail.Read. A Microsoft 365 admin grants them for their whole organisation at
 *    https://login.microsoftonline.com/{tenant}/adminconsent. We then get app-only tokens for that organisation with the
 *    client-credentials grant (scope https://graph.microsoft.com/.default) and send as /users/{address}/... Graph only
 *    resolves users inside that organisation, and the organisation's admin can narrow the app to some mailboxes with an
 *    Exchange application access policy / RBAC for Applications.
 *  - Google Workspace: domain-wide delegation. The platform has one Google service account (Worker secret
 *    GOOGLE_WORKSPACE_SERVICE_ACCOUNT, its JSON key); a Workspace super admin adds its client id with the scope gmail.send
 *    in Google Admin → Security → API controls → Domain-wide delegation. We then mint a token per person (JWT bearer,
 *    sub = their address) to send as them. Nothing else in the domain is reachable: only gmail.send is asked for.
 *
 * Proving which organisation a business owns (so one business can never send as another company's people):
 *  - Microsoft: the organisation id (tid) comes from the id_token Microsoft's token endpoint hands us after the person
 *    signs in (TLS, OIDC 3.1.3.7), never from a URL parameter; the person must hold a role that can grant the approval
 *    (wids: Global Administrator or Privileged Role Administrator); admin consent is then asked for that tid only.
 *  - Google: the Workspace domain (hd) comes from the id_token the same way, and the person who signs in must be a
 *    Workspace admin (their own directory record, read with their own sign-in, says isAdmin or isDelegatedAdmin).
 *  - One organisation or domain belongs to one business only (unique index on integrations.company_mail).
 */
import "server-only";
import { z } from "zod";
import { ProviderError } from "../errors";
import { call, defaultHttp, emailOrNull, idTokenClaims, TokenAnswer } from "./calendar-http";
import type { Http } from "./apollo";

/** Adapter key for Google Workspace company mail. */
export const GOOGLE_WORKSPACE_MAIL_KEY = "GoogleWorkspaceMail";
/** Registry key for a Microsoft 365 company connection. */
export const MICROSOFT_365_MAIL_KEY = "Microsoft365Mail";
/**
 * Environment variable holding the Google Workspace service account, which sends as each person after the admin
 * approves domain-wide delegation.
 */
export const GOOGLE_SA_ENV = "GOOGLE_WORKSPACE_SERVICE_ACCOUNT";
/** Gmail send-only permission, the only mail permission a company connection asks for. */
export const GMAIL_SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send";
const DIRECTORY_SELF_SCOPE = "https://www.googleapis.com/auth/admin.directory.user.readonly";
const GOOGLE_AUTH = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
const MS_LOGIN = "https://login.microsoftonline.com";
const GRAPH_DEFAULT = "https://graph.microsoft.com/.default";

/** A Microsoft organisation id is a GUID; a Google Workspace domain is a plain DNS name. Anything else is refused. */
export const isTenantId = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
/**
 * True for a plain DNS name. Domains come from sign-in tokens and are still checked, so nothing odd reaches a query
 * or a URL.
 */
export const isDomain = (s: unknown): s is string => typeof s === "string" && s.length <= 253 && /^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/i.test(s);
/** The domain part of an address, lower-cased. */
export const domainOf = (address: string) => address.slice(address.lastIndexOf("@") + 1).toLowerCase();

// ---------- The owner's sign-in (who they are, which organisation) ----------

/** Google sign-in for the company connect: identity plus the person's own directory record (to prove they're an admin). */
export function googleCompanyAuthorizeUrl(p: { clientId: string; state: string; codeChallenge: string; redirectUri: string }): string {
  const q = new URLSearchParams({ client_id: p.clientId, redirect_uri: p.redirectUri, response_type: "code", scope: ["openid", "email", DIRECTORY_SELF_SCOPE].join(" "),
    prompt: "select_account consent", include_granted_scopes: "false", state: p.state, code_challenge: p.codeChallenge, code_challenge_method: "S256", access_type: "online" });
  return `${GOOGLE_AUTH}?${q.toString()}`;
}

/** Microsoft sign-in for the company connect: identity only (openid, email, profile). The mail permissions come from admin consent. */
export function microsoftCompanyAuthorizeUrl(p: { clientId: string; state: string; codeChallenge: string; redirectUri: string }): string {
  const q = new URLSearchParams({ client_id: p.clientId, response_type: "code", redirect_uri: p.redirectUri, response_mode: "query", scope: "openid email profile",
    state: p.state, code_challenge: p.codeChallenge, code_challenge_method: "S256", prompt: "select_account" });
  return `${MS_LOGIN}/organizations/oauth2/v2.0/authorize?${q.toString()}`;
}

/** The organisation-wide consent page, for the organisation the person just proved they belong to. */
export function microsoftAdminConsentUrl(p: { clientId: string; tenantId: string; state: string; redirectUri: string }): string {
  if (!isTenantId(p.tenantId)) throw new ProviderError("bad_request", "Not a Microsoft organisation id");
  const q = new URLSearchParams({ client_id: p.clientId, redirect_uri: p.redirectUri, state: p.state, scope: GRAPH_DEFAULT });
  return `${MS_LOGIN}/${p.tenantId}/v2.0/adminconsent?${q.toString()}`;
}

/** Who signed in, from the id_token in the token endpoint's own answer. */
export type CompanyIdentity = { email: string; directory: string; accessToken: string };
/**
 * Entra directory roles (well-known role template ids) that can grant an app organisation-wide Microsoft Graph application
 * permissions: Global Administrator and Privileged Role Administrator. They arrive in the id_token's `wids` claim when the
 * Entra app's manifest sets groupMembershipClaims to "DirectoryRole" (or "All"); with no claim the sign-in is refused, so
 * a missing setting fails closed.
 */
export const MS_CONSENT_ADMIN_ROLES = ["62e90394-69f5-4237-9190-012177145e10", "e8611ab8-c189-46e8-94e1-60213ab1f814"];

/** Swaps the Google sign-in code; the Workspace domain is the id_token's hd claim (absent for personal Gmail). */
export async function googleCompanyExchange(http: Http = defaultHttp, client: { clientId: string; clientSecret: string }, p: { code: string; verifier: string; redirectUri: string },
  signal: AbortSignal): Promise<CompanyIdentity> {
  const t = TokenAnswer.safeParse(await call(http, "Google", GOOGLE_TOKEN, { form: { client_id: client.clientId, client_secret: client.clientSecret, grant_type: "authorization_code",
    code: p.code, code_verifier: p.verifier, redirect_uri: p.redirectUri } }, signal));
  if (!t.success) throw new ProviderError("server", "Google sent an unreadable token answer");
  const c = idTokenClaims(t.data.id_token);
  const email = emailOrNull(c.email);
  if (c.aud !== client.clientId || !email || c.email_verified !== true) throw new ProviderError("auth", "Google didn’t confirm who signed in");
  const hd = typeof c.hd === "string" ? c.hd.toLowerCase() : "";
  if (!isDomain(hd)) throw new ProviderError("bad_request", "personal");
  return { email, directory: hd, accessToken: t.data.access_token };
}

/** Whether the person who signed in is a Google Workspace admin, read from their own directory record with their own token. */
export async function googleIsWorkspaceAdmin(http: Http = defaultHttp, accessToken: string, email: string, signal: AbortSignal): Promise<boolean> {
  try {
    const r = z.object({ isAdmin: z.boolean().optional(), isDelegatedAdmin: z.boolean().optional() }).passthrough().safeParse(
      await call(http, "Google", `https://admin.googleapis.com/admin/directory/v1/users/${encodeURIComponent(email)}?fields=isAdmin,isDelegatedAdmin`, { token: accessToken }, signal));
    return r.success && (r.data.isAdmin === true || r.data.isDelegatedAdmin === true);
  } catch (e) {
    // Google refuses the directory to people who aren't admins: that's a "no", not an outage.
    if (e instanceof ProviderError && (e.kind === "auth" || e.kind === "bad_request")) return false;
    throw e;
  }
}

/** Swaps the Microsoft sign-in code; the organisation is the id_token's tid. Personal Microsoft accounts are refused. */
export async function microsoftCompanyExchange(http: Http = defaultHttp, client: { clientId: string; clientSecret: string }, p: { code: string; verifier: string; redirectUri: string },
  signal: AbortSignal): Promise<CompanyIdentity & { isAdmin: boolean }> {
  const t = TokenAnswer.safeParse(await call(http, "Microsoft", `${MS_LOGIN}/organizations/oauth2/v2.0/token`, { form: { client_id: client.clientId, client_secret: client.clientSecret,
    grant_type: "authorization_code", code: p.code, code_verifier: p.verifier, redirect_uri: p.redirectUri, scope: "openid email profile" } }, signal));
  if (!t.success) throw new ProviderError("server", "Microsoft sent an unreadable token answer");
  const c = idTokenClaims(t.data.id_token);
  const email = emailOrNull(c.email) ?? emailOrNull(c.preferred_username);
  // 9188040d-… is the tenant of personal Microsoft accounts (outlook.com, hotmail.com): no organisation to connect.
  if (c.aud !== client.clientId || !email || !isTenantId(c.tid)) throw new ProviderError("auth", "Microsoft didn’t confirm who signed in");
  if (String(c.tid).toLowerCase() === "9188040d-6c67-4c5b-b112-36a304b66dad") throw new ProviderError("bad_request", "personal");
  // The person finishing the connect must be able to grant the approval themselves: an earlier approval for the
  // organisation must never let an ordinary employee attach their company to a business.
  const wids = Array.isArray(c.wids) ? c.wids.filter((w): w is string => typeof w === "string").map((w) => w.toLowerCase()) : [];
  return { email, directory: String(c.tid).toLowerCase(), accessToken: t.data.access_token, isAdmin: wids.some((w) => MS_CONSENT_ADMIN_ROLES.includes(w)) };
}

// ---------- Tokens for sending ----------

/** An app-only Graph token for one organisation (client credentials). Refused (auth) until its admin has consented. */
export async function microsoftAppToken(http: Http = defaultHttp, client: { clientId: string; clientSecret: string }, tenantId: string, signal: AbortSignal):
  Promise<{ accessToken: string; expiresAt: Date }> {
  if (!isTenantId(tenantId)) throw new ProviderError("auth", "Not a Microsoft organisation id");
  const t = TokenAnswer.safeParse(await call(http, "Microsoft", `${MS_LOGIN}/${tenantId}/oauth2/v2.0/token`, { form: { client_id: client.clientId, client_secret: client.clientSecret,
    grant_type: "client_credentials", scope: GRAPH_DEFAULT } }, signal));
  if (!t.success) throw new ProviderError("server", "Microsoft sent an unreadable token answer");
  return { accessToken: t.data.access_token, expiresAt: new Date(Date.now() + t.data.expires_in * 1000) };
}

const ServiceAccount = z.object({ client_email: z.string().email().max(320), private_key: z.string().min(100).max(10_000), client_id: z.string().regex(/^\d{5,40}$/) }).passthrough();
/** The platform's Google service account (Worker secret), or null when it isn't set. Only client_id is ever shown (owners need it for Google Admin). */
export function serviceAccount(): z.infer<typeof ServiceAccount> | null {
  const raw = process.env[GOOGLE_SA_ENV] ?? "";
  if (!raw) return null;
  try { const r = ServiceAccount.safeParse(JSON.parse(raw)); return r.success ? r.data : null; } catch { return null; }
}
/** The service account's public client id, for the owner's Google Admin step. */
export const serviceAccountClientId = () => serviceAccount()?.client_id ?? null;

const b64url = (b: ArrayBuffer | Uint8Array | string) => Buffer.from(typeof b === "string" ? b : new Uint8Array(b as ArrayBuffer)).toString("base64url");
let keyCache: { pem: string; key: CryptoKey } | null = null;
async function signingKey(pem: string): Promise<CryptoKey> {
  if (keyCache?.pem === pem) return keyCache.key;
  const der = Buffer.from(pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "").replace(/\s+/g, ""), "base64");
  const key = await globalThis.crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  keyCache = { pem, key };
  return key;
}

/**
 * A token to send as one person in a Workspace domain that delegated gmail.send to our service account (JWT bearer,
 * RFC 7523, signed with WebCrypto so it runs on Workers). Google refuses it (auth) until the domain's admin has
 * delegated the scope.
 */
export async function googleDelegatedToken(http: Http = defaultHttp, address: string, signal: AbortSignal, now = Date.now()): Promise<{ accessToken: string; expiresAt: Date }> {
  const sa = serviceAccount();
  if (!sa) throw new ProviderError("auth", `${GOOGLE_SA_ENV} is not set`);
  const iat = Math.floor(now / 1000);
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({ iss: sa.client_email, sub: address, scope: GMAIL_SEND_SCOPE, aud: GOOGLE_TOKEN, iat, exp: iat + 3600 }));
  const sig = await globalThis.crypto.subtle.sign("RSASSA-PKCS1-v1_5", await signingKey(sa.private_key), new TextEncoder().encode(`${head}.${body}`));
  const t = TokenAnswer.safeParse(await call(http, "Google", GOOGLE_TOKEN, { form: { grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${head}.${body}.${b64url(sig)}` } }, signal));
  if (!t.success) throw new ProviderError("server", "Google sent an unreadable token answer");
  return { accessToken: t.data.access_token, expiresAt: new Date(now + t.data.expires_in * 1000) };
}
