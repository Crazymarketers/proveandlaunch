import "server-only";
import { z } from "zod";
import { ProviderError } from "../errors";
import type { Http } from "./apollo";

/**
 * "Sign in with <partner>": the platform's own partner account connected by an OAuth 2 sign-in instead of a pasted API
 * key. This file holds what each partner documents about its sign-in and the standard OAuth calls (build the sign-in
 * address, swap the code, refresh, revoke). platform-oauth.ts runs the flow and keeps the tokens.
 *
 * Which partners offer it (checked against each partner's own docs and SDK on 2026-12-06):
 *  - Resend: OAuth 2.1 with PKCE S256 required, endpoints under https://api.resend.com/oauth/ (authorize, token, revoke).
 *    Scopes "emails:send" (sending only) and "full_access". Access tokens last 900 s; refresh tokens 60 days from when
 *    they were last issued and rotate on every use. A remote web app is pre-registered by Resend, which issues a client
 *    id and, for a confidential client (ours), a client secret sent in the token request body (client_secret_post).
 *  - Telnyx: OAuth 2.0 authorization code with PKCE at https://api.telnyx.com/v2/oauth/authorize and /v2/oauth/token
 *    (telnyx-node 7.33 resources/oauth). We create a confidential OAuth client in the Telnyx portal (or POST
 *    /v2/oauth_clients) with our callback as a redirect URI; the token endpoint takes HTTP Basic client auth. The client's
 *    allowed scopes are chosen when it is created; TELNYX_OAUTH_SCOPES asks for specific ones.
 *  - Apollo: OAuth 2.0 authorization code for approved partners only. Register at Settings → Integrations → API → OAuth
 *    registration; Apollo approves the app, then issues a client id and secret. Sign-in page
 *    https://app.apollo.io/#/oauth/authorize, token https://app.apollo.io/api/v1/oauth/token. Scopes are picked at
 *    registration (APOLLO_OAUTH_SCOPES asks for specific ones). Apollo documents no PKCE, so none is sent. Tokens act as
 *    the Apollo user who signed in, who must be an Apollo admin (or hold "authorize third-party apps").
 *
 * Not offered, so these stay copy and paste: Lusha, TheirStack, Treg, Saleshandy (API keys only) and the AI models. For
 * Google, Microsoft and RingCentral the console holds our OAuth app's client secret, which is what makes sign-in work
 * for each person, so it can't itself come from a sign-in; people already sign in with those in their own settings.
 * Stripe's platform key stays a Worker secret; businesses already connect their own Stripe with Stripe Connect.
 *
 * Everything a partner sends back is untrusted: parsed with zod, size-capped, and never logged.
 */

/** What one partner documents about signing in, and where our app's id and secret live (Worker secrets). */
export type PlatformSignInSpec = {
  /** The partner's name, as on the button ("Sign in with Resend"). Console only. */
  name: string;
  /** Worker secrets holding our OAuth app's client id and client secret for this partner. */
  clientIdEnv: string;
  clientSecretEnv: string;
  /** Optional env var with space-separated scopes to ask for instead of `scopes`. */
  scopesEnv?: string;
  authorizeUrl: string;
  tokenUrl: string;
  revokeUrl?: string;
  /** Scopes to ask for when the env var isn't set. Empty = don't send a scope (the app's registered scopes apply). */
  scopes: string[];
  /** Scopes the sign-in must grant, or it is refused. Only checked when the partner reports the granted scopes. */
  requiredScopes: string[];
  pkce: boolean;
  /** How our app proves itself at the token endpoint. */
  clientAuth: "basic" | "post";
  /** How long a refresh token lasts when the partner doesn't say (ms), or null when it doesn't expire. */
  refreshTtlMs: number | null;
  /** Where the super admin creates the app, in one plain sentence. */
  setup: string;
};

/**
 * The partners the super admin can connect by signing in (instead of pasting a key), with each one's endpoints and
 * rules.
 */
export const PLATFORM_SIGN_IN: Record<string, PlatformSignInSpec> = {
  Resend: {
    name: "Resend", clientIdEnv: "RESEND_OAUTH_CLIENT_ID", clientSecretEnv: "RESEND_OAUTH_CLIENT_SECRET",
    authorizeUrl: "https://api.resend.com/oauth/authorize", tokenUrl: "https://api.resend.com/oauth/token", revokeUrl: "https://api.resend.com/oauth/revoke",
    // Platform email only ever sends: the narrowest scope that works.
    scopes: ["emails:send"], requiredScopes: ["emails:send"], pkce: true, clientAuth: "post", refreshTtlMs: 60 * 86_400_000,
    setup: "Ask Resend to pre-register a confidential OAuth client for this app (Resend issues the client id and secret).",
  },
  Telnyx: {
    name: "Telnyx", clientIdEnv: "TELNYX_OAUTH_CLIENT_ID", clientSecretEnv: "TELNYX_OAUTH_CLIENT_SECRET", scopesEnv: "TELNYX_OAUTH_SCOPES",
    authorizeUrl: "https://api.telnyx.com/v2/oauth/authorize", tokenUrl: "https://api.telnyx.com/v2/oauth/token",
    scopes: [], requiredScopes: [], pkce: true, clientAuth: "basic", refreshTtlMs: null,
    setup: "Create a confidential OAuth client in the Telnyx portal with this callback address as its redirect URI.",
  },
  Apollo: {
    name: "Apollo", clientIdEnv: "APOLLO_OAUTH_CLIENT_ID", clientSecretEnv: "APOLLO_OAUTH_CLIENT_SECRET", scopesEnv: "APOLLO_OAUTH_SCOPES",
    authorizeUrl: "https://app.apollo.io/#/oauth/authorize", tokenUrl: "https://app.apollo.io/api/v1/oauth/token",
    scopes: [], requiredScopes: [], pkce: false, clientAuth: "post", refreshTtlMs: null,
    setup: "Register the app in Apollo (Settings → Integrations → API → OAuth registration). Apollo must approve it before sign-in works.",
  },
};

/** Our OAuth app for a partner, from the Worker secrets; null until both are set. */
export function signInClient(spec: PlatformSignInSpec): { clientId: string; clientSecret: string } | null {
  const clientId = (process.env[spec.clientIdEnv] ?? "").trim(), clientSecret = (process.env[spec.clientSecretEnv] ?? "").trim();
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

/** The scopes to ask for: the env override when set, else the spec's. */
export function requestedScopes(spec: PlatformSignInSpec): string[] {
  const raw = spec.scopesEnv ? (process.env[spec.scopesEnv] ?? "").trim() : "";
  const list = raw ? raw.split(/\s+/) : spec.scopes;
  return list.filter((s) => /^[A-Za-z0-9_:.\-/]{1,80}$/.test(s)).slice(0, 30);
}

/** The partner's sign-in address. Apollo's lives after a "#", so the query is appended to the whole address either way. */
export function authorizeUrl(spec: PlatformSignInSpec, p: { clientId: string; state: string; codeChallenge: string; redirectUri: string }): string {
  const q = new URLSearchParams({ response_type: "code", client_id: p.clientId, redirect_uri: p.redirectUri, state: p.state });
  const scopes = requestedScopes(spec);
  if (scopes.length) q.set("scope", scopes.join(" "));
  if (spec.pkce) { q.set("code_challenge", p.codeChallenge); q.set("code_challenge_method", "S256"); }
  return `${spec.authorizeUrl}${spec.authorizeUrl.includes("?") ? "&" : "?"}${q.toString()}`;
}

/** Tokens a partner handed back, in our terms. */
export type SignInTokens = { accessToken: string; refreshToken?: string; expiresAt: Date | null; refreshExpiresAt: Date | null; scopes: string[] | null };

const TokenAnswer = z.object({
  access_token: z.string().min(8).max(8192),
  refresh_token: z.string().min(8).max(8192).optional(),
  expires_in: z.coerce.number().int().positive().max(10 * 365 * 86_400).optional(),
  refresh_token_expires_in: z.coerce.number().int().positive().max(10 * 365 * 86_400).optional(),
  scope: z.string().max(2000).optional(),
}).passthrough();

const clipError = (s: unknown) => (typeof s === "string" ? s.replace(/[^a-z_]/gi, "").slice(0, 40) : "");

/** One POST to the partner's token or revoke endpoint, with our app's credentials the way the partner wants them. */
async function postForm(spec: PlatformSignInSpec, http: Http, url: string, client: { clientId: string; clientSecret: string }, form: Record<string, string>, signal: AbortSignal) {
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json", "user-agent": "proveandlaunch" };
  const body = { ...form };
  if (spec.clientAuth === "basic") headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(client.clientId)}:${encodeURIComponent(client.clientSecret)}`).toString("base64")}`;
  else Object.assign(body, { client_id: client.clientId, client_secret: client.clientSecret });
  try {
    const res = await http(url, { method: "POST", headers, body: new URLSearchParams(body).toString(), signal });
    return { status: res.status, text: (await res.text()).slice(0, 20_000) };
  } catch {
    if (signal.aborted) throw new ProviderError("timeout", `${spec.name} took too long to answer`);
    throw new ProviderError("network", `Could not reach ${spec.name}`);
  }
}

/** Reads a token answer; a refused code or refresh token is "auth" (sign in again), anything else is the partner's trouble. */
function readTokens(spec: PlatformSignInSpec, r: { status: number; text: string }, now: number): SignInTokens {
  let json: unknown = null;
  try { json = JSON.parse(r.text); } catch { /* not JSON */ }
  if (r.status < 200 || r.status >= 300) {
    const error = clipError((json as { error?: unknown } | null)?.error);
    if (error === "invalid_grant" || error === "invalid_client" || error === "unauthorized_client" || r.status === 401) throw new ProviderError("auth", `${spec.name} refused the sign-in${error ? ` (${error})` : ""}`);
    if (r.status === 429) throw new ProviderError("rate_limited", `${spec.name} is busy`, 2000);
    if (r.status >= 500) throw new ProviderError("server", `${spec.name} had a problem`);
    throw new ProviderError("bad_request", `${spec.name} didn’t accept the request${error ? ` (${error})` : ""}`);
  }
  const t = TokenAnswer.safeParse(json);
  if (!t.success) throw new ProviderError("server", `${spec.name}’s answer had no access token`);
  const refreshTtl = t.data.refresh_token_expires_in ? t.data.refresh_token_expires_in * 1000 : spec.refreshTtlMs;
  return {
    accessToken: t.data.access_token, refreshToken: t.data.refresh_token,
    expiresAt: t.data.expires_in ? new Date(now + t.data.expires_in * 1000) : null,
    refreshExpiresAt: t.data.refresh_token && refreshTtl ? new Date(now + refreshTtl) : null,
    scopes: t.data.scope === undefined ? null : t.data.scope.split(/[\s,]+/).filter(Boolean).slice(0, 50),
  };
}

/** Swaps the code from the sign-in redirect for tokens (server-side, with the client secret and the PKCE verifier). */
export async function exchangeCode(spec: PlatformSignInSpec, http: Http, client: { clientId: string; clientSecret: string },
  p: { code: string; verifier: string; redirectUri: string }, signal: AbortSignal, now = Date.now()): Promise<SignInTokens> {
  const form: Record<string, string> = { grant_type: "authorization_code", code: p.code, redirect_uri: p.redirectUri };
  if (spec.pkce) form.code_verifier = p.verifier;
  return readTokens(spec, await postForm(spec, http, spec.tokenUrl, client, form, signal), now);
}

/** Swaps a refresh token for a new access token (and, where the partner rotates them, a new refresh token). */
export async function refreshTokens(spec: PlatformSignInSpec, http: Http, client: { clientId: string; clientSecret: string }, refreshToken: string,
  signal: AbortSignal, now = Date.now()): Promise<SignInTokens> {
  return readTokens(spec, await postForm(spec, http, spec.tokenUrl, client, { grant_type: "refresh_token", refresh_token: refreshToken }, signal), now);
}

/** Ends the grant at the partner when the super admin signs out. Best effort: partners without a revoke address skip it. */
export async function revokeToken(spec: PlatformSignInSpec, http: Http, client: { clientId: string; clientSecret: string }, token: string, signal: AbortSignal): Promise<void> {
  if (!spec.revokeUrl) return;
  await postForm(spec, http, spec.revokeUrl, client, { token, token_type_hint: "refresh_token" }, signal);
}
