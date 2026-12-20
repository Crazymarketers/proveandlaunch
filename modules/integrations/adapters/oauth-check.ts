/**
 * A free, side-effect-free check that a partner's OAuth app (client id and secret) is set up right, used by the
 * console's key check for every OAuth partner. Separate from the live adapters so each one reuses the same rule
 * instead of writing its own.
 */
import { ProviderError } from "../errors";
import type { Http } from "./apollo";

/** A made-up sign-in code. Providers refuse it, so nothing is ever issued by a check. */
export const CHECK_CODE = "proveandlaunch-key-check-not-a-real-code";

/**
 * Checks an OAuth app's client id and secret without anyone signing in and without side effects: it offers the provider's
 * token endpoint a made-up sign-in code. A provider that accepts the app's id and secret then refuses the code
 * ("invalid_grant"); one that doesn't know the app, or the secret, answers "invalid_client" (or 401). Anything else is
 * reported as "couldn't confirm" rather than guessed green. Free: no token is issued and nothing is charged.
 */
export async function checkOAuthClient(p: {
  http: Http; provider: string; tokenUrl: string; clientId: string; secret: string; redirectUri: string; basic: boolean;
  extra?: Record<string, string>; signal: AbortSignal; clientIdEnv?: string;
}): Promise<string> {
  const form: Record<string, string> = { grant_type: "authorization_code", code: CHECK_CODE, redirect_uri: p.redirectUri, ...(p.extra ?? {}) };
  if (!p.basic) Object.assign(form, { client_id: p.clientId, client_secret: p.secret });
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
  if (p.basic) headers.authorization = `Basic ${Buffer.from(`${p.clientId}:${p.secret}`).toString("base64")}`;
  let status: number, text: string;
  try {
    const res = await p.http(p.tokenUrl, { method: "POST", headers, body: new URLSearchParams(form).toString(), signal: p.signal });
    status = res.status; text = await res.text();
  } catch {
    if (p.signal.aborted) throw new ProviderError("timeout", `${p.provider} took too long to answer`);
    throw new ProviderError("network", `Could not reach ${p.provider}`);
  }
  let error = "", detail = "";
  try {
    const j = JSON.parse(text) as { error?: unknown; error_description?: unknown };
    if (typeof j?.error === "string") error = j.error.replace(/[^a-z_]/gi, "").slice(0, 40);
    // Only short, known codes are read from the description (it is provider text): Microsoft's AADSTS numbers.
    if (typeof j?.error_description === "string") detail = /\bAADSTS\d{5,7}\b/.exec(j.error_description)?.[0] ?? "";
  } catch { /* not JSON */ }
  if (error === "invalid_grant") return "App id and secret accepted";
  if (error === "invalid_client" || error === "unauthorized_client" || status === 401) throw new ProviderError("auth", refusedApp(p.provider, p.clientIdEnv, detail, error));
  if (status === 429) throw new ProviderError("rate_limited", `${p.provider} is busy`);
  if (status >= 500) throw new ProviderError("server", `${p.provider} had a problem`);
  throw new ProviderError("bad_request", `${p.provider} gave an answer we couldn’t read${error ? ` (${error})` : ""}`);
}

/**
 * What to fix when a provider refuses our OAuth app, in plain words. Microsoft says which half is wrong (AADSTS codes);
 * the others don't, so the sentence names both the client ID (a Cloudflare secret) and the pasted client secret.
 */
export function refusedApp(provider: string, clientIdEnv: string | undefined, detail: string, error: string): string {
  const where = clientIdEnv ? `${clientIdEnv} in Cloudflare` : "the client ID";
  // AADSTS7000215: wrong secret, most often the secret's ID pasted instead of its Value. AADSTS7000222: secret expired.
  if (detail === "AADSTS7000215") return `${provider} refused the app secret. Paste the secret’s Value (shown once when you create it), not its Secret ID`;
  if (detail === "AADSTS7000222") return `${provider} refused the app secret because it has expired. Make a new client secret in the app registration and paste its Value`;
  // AADSTS700016: no app with that client ID (wrong ID, or the app isn't set to "any organization").
  if (detail === "AADSTS700016") return `${provider} refused the app: it can’t find an app with the client ID in ${where}. Check it matches the app’s Application (client) ID and that the app accepts accounts in any organization`;
  if (error === "unauthorized_client") return `${provider} refused the app: it isn’t allowed to sign people in yet. In ${provider}’s app settings, turn on sign-in with an authorization code (3-legged OAuth) and check ${where} is this app’s client ID`;
  return `${provider} refused the app. Check that ${where} is this app’s client ID and that you pasted this app’s client secret (not another app’s, and not expired)`;
}
