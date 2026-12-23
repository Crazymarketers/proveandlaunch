/** Shared HTTP plumbing for the calendar adapters: one place maps a provider's status codes to our failure kinds. */
import "server-only";
import { z } from "zod";
import { ProviderError } from "../errors";
import type { Http, HttpResponse } from "./apollo";
import type { AttendeeResponse } from "../ports";

/** The real fetch, typed for the calendar adapters; tests swap in their own. */
export const defaultHttp: Http = (url, init) => fetch(url, init) as unknown as Promise<HttpResponse>;

/**
 * One calendar API request: method, bearer token, JSON or form body, extra headers, and whether a missing item is
 * fine.
 */
export type Req = { method?: string; token?: string; json?: unknown; form?: Record<string, string>; headers?: Record<string, string>; okMissing?: boolean };

/** Calls the provider and returns parsed JSON (or null for an empty body, or for 404/410 when okMissing). */
export async function call(http: Http, name: string, url: string, r: Req, signal: AbortSignal): Promise<unknown> {
  const headers: Record<string, string> = { accept: "application/json", ...(r.headers ?? {}) };
  if (r.token) headers.authorization = `Bearer ${r.token}`;
  let body: string | undefined;
  if (r.json !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(r.json); }
  if (r.form) { headers["content-type"] = "application/x-www-form-urlencoded"; body = new URLSearchParams(r.form).toString(); }
  let res: HttpResponse;
  try {
    res = await http(url, { method: r.method ?? (body ? "POST" : "GET"), headers, body, signal });
  } catch (e) {
    if (signal.aborted) throw new ProviderError("timeout", "Request cancelled after the time limit");
    throw e instanceof ProviderError ? e : new ProviderError("network", `Could not reach ${name}`);
  }
  if (r.okMissing && (res.status === 404 || res.status === 410)) return null;
  const text = await res.text().catch(() => "");
  let json: unknown = null;
  if (text) { try { json = JSON.parse(text); } catch { json = null; } }
  if (res.status >= 200 && res.status < 300) return json;
  // Only the provider's error code travels on (never the body: it may echo personal data).
  const code = errorCode(json);
  const msg = `${name} ${res.status}${code ? ` ${code}` : ""}`;
  if (res.status === 401 || (res.status === 400 && /invalid_grant|unauthorized_client|invalid_client/.test(code))) throw new ProviderError("auth", msg);
  if (res.status === 403 && /rateLimit|quota|userRateLimit/i.test(code)) throw new ProviderError("rate_limited", msg, 60_000);
  if (res.status === 403) throw new ProviderError("auth", msg);
  if (res.status === 429) {
    const after = Number(res.headers.get("retry-after"));
    throw new ProviderError("rate_limited", msg, Number.isFinite(after) && after > 0 ? after * 1000 : 30_000);
  }
  if (res.status >= 500) throw new ProviderError("server", msg);
  throw new ProviderError("bad_request", msg);
}

function errorCode(j: unknown): string {
  if (!j || typeof j !== "object") return "";
  const o = j as Record<string, unknown>;
  if (typeof o.error === "string") return o.error.slice(0, 60);
  const e = o.error as Record<string, unknown> | undefined;
  if (e && typeof e === "object") {
    const reason = Array.isArray(e.errors) && e.errors[0] && typeof (e.errors[0] as Record<string, unknown>).reason === "string" ? String((e.errors[0] as Record<string, unknown>).reason) : "";
    return String(reason || e.code || e.status || "").replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 60);
  }
  return "";
}

// ---------- Validating what comes back (provider data is untrusted) ----------

/** A string schema that strips tags and control characters and caps the length. */
export const clean = (max: number) => z.string().transform((s) => s.replace(/<[^>]*>/g, "").replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, max));
/** A time string schema, normalised to ISO 8601. */
export const iso = z.string().refine((s) => Number.isFinite(Date.parse(s)), "not a time").transform((s) => new Date(s).toISOString());
const EMAIL = /^[^\s@]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
/** A lower-cased email when the value looks like one, else null. */
export const emailOrNull = (s: unknown) => (typeof s === "string" && s.length <= 320 && EMAIL.test(s.trim()) ? s.trim().toLowerCase() : null);
/** A join link we are willing to show: https only, short, no credentials. */
export function safeUrl(u: unknown): string | null {
  if (typeof u !== "string" || u.length > 500) return null;
  try {
    const x = new URL(u);
    return x.protocol === "https:" && !x.username && !x.password ? x.toString() : null;
  } catch { return null; }
}
/** Maps a provider's attendee response to ours. */
export function response(s: unknown): AttendeeResponse {
  const v = String(s ?? "").toLowerCase();
  return v === "accepted" ? "accepted" : v === "declined" ? "declined" : v === "tentative" || v === "tentativelyaccepted" ? "tentative" : "needs_action";
}

/** Reads the payload of an id_token we received straight from the provider's token endpoint over TLS (OIDC 3.1.3.7: no signature check needed there). */
export function idTokenClaims(idToken: unknown): Record<string, unknown> {
  if (typeof idToken !== "string") return {};
  const part = idToken.split(".")[1];
  if (!part || part.length > 8000) return {};
  try { return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>; } catch { return {}; }
}

/** An OAuth token endpoint's answer. */
export const TokenAnswer = z.object({
  access_token: z.string().min(1).max(8000), refresh_token: z.string().min(1).max(8000).optional(),
  expires_in: z.coerce.number().int().positive().max(86400 * 30).default(3600), scope: z.string().max(4000).default(""), id_token: z.string().max(12000).optional(),
}).passthrough();
