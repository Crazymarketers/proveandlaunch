/**
 * Connecting a person's own account (OAuth 2 authorization code with PKCE S256). The state and the code verifier live
 * in an encrypted, HttpOnly, SameSite=Lax cookie bound to the person, their business and the provider for ten minutes,
 * so a callback can't be replayed into someone else's session, and the client secret never leaves the server.
 */
import "server-only";
import { createHash, randomBytes } from "node:crypto";
import type { Queryable } from "@/shared/db/client";
import { decryptConnection, encryptConnection } from "@/shared/security/crypto";
import { assertCan, type Actor } from "@/modules/identity/permissions";
import { ProviderError } from "./errors";
import { isSwitchedOn } from "./catalog";
import { saveUserConnection, userAdapter, type UserConnectionSummary } from "./user-connections";

/**
 * Cookie that holds an OAuth attempt's state and verifier, encrypted and bound to the person. `__Host-` keeps it
 * on this host only.
 */
export const OAUTH_COOKIE = "__Host-pl_oauth";
/** How long a connect attempt may take before its state expires. */
export const STATE_TTL_MS = 600_000;
/** Why connecting an account failed. */
export type ConnectError = "denied" | "expired" | "mismatch" | "scopes" | "failed" | "unavailable";

const b64url = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const cookieAad = (providerKey: string) => `oauth-state:${providerKey}`;

/** Only a same-site relative path, so the redirect after connecting can't send anyone elsewhere. */
export function safeReturnTo(raw: string | null | undefined, fallback = "/sales"): string {
  const v = (raw ?? "").trim();
  if (!v.startsWith("/") || v.startsWith("//") || v.includes("\\") || /[\r\n\t]/.test(v) || v.length > 300) return fallback;
  return v;
}

/** The OAuth callback URL for a provider. */
export function redirectUri(providerKey: string, appUrl = process.env.APP_URL ?? ""): string {
  return `${appUrl.replace(/\/$/, "")}/api/oauth/${encodeURIComponent(providerKey)}/callback`;
}

type State = { s: string; v: string; t: string; u: string; p: string; r: string; exp: number };

/** Builds the provider's sign-in URL and the cookie that remembers this attempt. */
export function startConnect(actor: Actor, providerKey: string, returnTo: string | null, now = Date.now()): { url: string; cookie: string } {
  assertCan(actor, "sales.workspace", { tenantId: actor.tenantId });
  const def = userAdapter(providerKey);
  if (!def.oauth?.authorizeUrl || !def.oauth.exchange) throw new Error("That provider has no sign-in");
  if (!isSwitchedOn(def)) throw new Error("That provider isn't switched on yet");
  const verifier = b64url(randomBytes(48));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const state = b64url(randomBytes(24));
  const st: State = { s: state, v: verifier, t: actor.tenantId!, u: actor.userId, p: providerKey, r: safeReturnTo(returnTo), exp: now + STATE_TTL_MS };
  return { url: def.oauth.authorizeUrl({ state, codeChallenge: challenge, redirectUri: redirectUri(providerKey) }), cookie: encryptConnection(JSON.stringify(st), cookieAad(providerKey)) };
}

/** The connected account, or why connecting failed, plus where to send the person back to. */
export type FinishResult = { ok: true; connection: UserConnectionSummary; returnTo: string } | { ok: false; error: ConnectError; returnTo: string };

/** Reads the remembered attempt; null when missing, tampered with, from another provider or expired. */
export function readState(cookie: string | undefined, providerKey: string, now = Date.now()): State | null {
  if (!cookie) return null;
  try {
    const st = JSON.parse(decryptConnection(cookie, cookieAad(providerKey))) as State;
    return st.p === providerKey && st.exp > now ? st : null;
  } catch { return null; }
}

/**
 * The provider sent the person back. Checks the state against the cookie and the signed-in person, swaps the code
 * (server-side, with the client secret), refuses a sign-in missing a scope the feature needs, then stores the tokens
 * encrypted. `q` is the person's own business transaction.
 */
export async function finishConnect(q: Queryable, actor: Actor, providerKey: string, p: { code: string | null; state: string | null; error: string | null; cookie: string | undefined },
  now = Date.now()): Promise<FinishResult> {
  assertCan(actor, "sales.workspace", { tenantId: actor.tenantId });
  const st = readState(p.cookie, providerKey, now);
  const returnTo = st?.r ?? "/sales";
  if (!st) return { ok: false, error: "expired", returnTo };
  if (!p.state || p.state !== st.s || st.u !== actor.userId || st.t !== actor.tenantId) return { ok: false, error: "mismatch", returnTo };
  if (p.error || !p.code) return { ok: false, error: "denied", returnTo };
  const def = userAdapter(providerKey);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 10_000);
  try {
    const t = await def.oauth!.exchange!({ code: p.code.slice(0, 2000), verifier: st.v, redirectUri: redirectUri(providerKey) }, ac.signal);
    const missing = (def.oauth!.requiredScopes ?? []).filter((s) => !t.scopes.includes(s));
    if (missing.length) {
      if (def.oauth!.revoke) await def.oauth!.revoke(t.accessToken, ac.signal).catch(() => undefined);
      return { ok: false, error: "scopes", returnTo };
    }
    const connection = await saveUserConnection(q, actor, { ...t, providerKey });
    return { ok: true, connection, returnTo };
  } catch (e) {
    if (e instanceof ProviderError && e.kind === "auth" && /not set|No key/i.test(e.message)) return { ok: false, error: "unavailable", returnTo };
    return { ok: false, error: "failed", returnTo };
  } finally {
    clearTimeout(timer);
  }
}
