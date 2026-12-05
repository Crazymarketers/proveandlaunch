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
  extra?: Record<string, string>; signal: AbortSignal;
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
  let error = "";
  try { const j = JSON.parse(text) as { error?: unknown }; if (typeof j?.error === "string") error = j.error.replace(/[^a-z_]/gi, "").slice(0, 40); } catch { /* not JSON */ }
  if (error === "invalid_grant") return "App id and secret accepted";
  if (error === "invalid_client" || error === "unauthorized_client" || status === 401) throw new ProviderError("auth", `${p.provider} refused the app id or secret`);
  if (status === 429) throw new ProviderError("rate_limited", `${p.provider} is busy`);
  if (status >= 500) throw new ProviderError("server", `${p.provider} had a problem`);
  throw new ProviderError("bad_request", `${p.provider} gave an answer we couldn’t read${error ? ` (${error})` : ""}`);
}
