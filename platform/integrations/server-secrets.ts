/**
 * Partners whose key is a server secret (a Cloudflare Worker secret) instead of a key in the vault: platform Stripe
 * and the sales assistant's AI model. The console shows their status, the masked key and a live check, and nothing
 * else: the key is never stored in the database, never sent to a browser and can't be entered on the console. It is
 * changed in Cloudflare (Workers → proveandlaunch → Settings → Variables and secrets), which keeps billing's key out of
 * the database entirely and keeps the "test keys only until go-live" guard in platform/billing/stripe.ts in charge.
 *
 * The check here is a free read with the provider (Stripe: the balance; Anthropic: the model list). It only answers
 * "does this key work"; the real calls stay in each provider's one adapter (platform/billing/stripe.ts, platform/ai).
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";
import type { Http } from "./adapters/apollo";
import { getCatalogHttp } from "./catalog";
import { ProviderError } from "./errors";

/** One partner whose key is a Worker secret, and how the console checks it. */
export type ServerSecretDef = {
  /** integrations.providers.key */
  key: string;
  /** The environment variable that holds the key. */
  env: string;
  /** Other secrets the provider needs, shown as "Set" or "Not set" (never their values). */
  extras: { label: string; env: string }[];
  /** A switch that must be on for the key to be used, e.g. AI_ADAPTER=live. */
  switch?: { env: string; on: string; label: string };
  /** Where to change it, in plain words. */
  where: string;
  check: (secret: string, signal: AbortSignal, http: Http) => Promise<string>;
};

const CLOUDFLARE = "Cloudflare → Workers → proveandlaunch → Settings → Variables and secrets";

/** Stripe: GET /v1/balance is free and read-only. A restricted key without balance access answers 403 but is real. */
async function checkStripe(secret: string, signal: AbortSignal, http: Http): Promise<string> {
  const res = await call(http, "https://api.stripe.com/v1/balance", { authorization: `Bearer ${secret}` }, signal, "Stripe");
  if (res.status === 401) throw new ProviderError("auth", "Stripe answered 401");
  if (res.status === 403) return "Stripe knows this key. It can’t read the balance, which is fine for a restricted key";
  failOn(res.status, "Stripe");
  let mode = "";
  try { mode = (JSON.parse(res.text) as { livemode?: boolean }).livemode ? "live mode" : "test mode"; } catch { /* not JSON */ }
  return mode ? `Key works · ${mode}` : "Key works";
}

/** Anthropic: GET /v1/models is free. */
async function checkAnthropic(secret: string, signal: AbortSignal, http: Http): Promise<string> {
  const res = await call(http, "https://api.anthropic.com/v1/models", { "x-api-key": secret, "anthropic-version": "2023-06-01" }, signal, "Anthropic");
  if (res.status === 401 || res.status === 403) throw new ProviderError("auth", `Anthropic answered ${res.status}`);
  failOn(res.status, "Anthropic");
  const chosen = process.env.AI_MODEL?.trim();
  let ids: string[] = [];
  try { ids = ((JSON.parse(res.text) as { data?: { id?: unknown }[] }).data ?? []).map((m) => (typeof m?.id === "string" ? m.id : "")).filter(Boolean); } catch { /* not JSON */ }
  if (!chosen || !ids.length) return "Key works";
  return ids.includes(chosen) ? `Key works · ${chosen} is available` : `Key works, but ${chosen.slice(0, 100)} isn’t in this account’s model list`;
}

async function call(http: Http, url: string, headers: Record<string, string>, signal: AbortSignal, name: string) {
  try {
    const r = await http(url, { method: "GET", signal, headers: { ...headers, accept: "application/json" } });
    return { status: r.status, text: await r.text() };
  } catch {
    if (signal.aborted) throw new ProviderError("timeout", `${name} took too long to answer`);
    throw new ProviderError("network", `Could not reach ${name}`);
  }
}
function failOn(status: number, name: string) {
  if (status === 429) throw new ProviderError("rate_limited", `${name} is busy`);
  if (status >= 500) throw new ProviderError("server", `${name} answered ${status}`);
  if (status < 200 || status >= 300) throw new ProviderError("server", `${name} answered ${status}`);
}

/**
 * The partners whose key is a server secret (Stripe, the AI models): set on the console, checked like other keys,
 * but read by the server only.
 */
export const SERVER_SECRETS: Record<string, ServerSecretDef> = {
  Stripe: {
    key: "Stripe", env: "STRIPE_SECRET_KEY", where: CLOUDFLARE, check: checkStripe,
    extras: [
      { label: "Billing webhook secret", env: "STRIPE_WEBHOOK_SECRET" },
      { label: "Connect webhook secret (businesses’ own Stripe)", env: "STRIPE_CONNECT_WEBHOOK_SECRET" },
    ],
  },
  assistant_llm: {
    key: "assistant_llm", env: "ANTHROPIC_API_KEY", where: CLOUDFLARE, check: checkAnthropic,
    extras: [],
    switch: { env: "AI_ADAPTER", on: "live", label: "AI_ADAPTER is set to live" },
  },
};

/** True when a partner's key is a server secret. */
export const isServerSecret = (key: string): boolean => Object.hasOwn(SERVER_SECRETS, key);

/** Known key prefixes we may show; anything else shows only the last four characters. */
const PREFIXES = ["sk_test_", "sk_live_", "rk_test_", "rk_live_", "sk-ant-api03-", "sk-ant-"];

/** Whether a server secret is set and how its last check went, for the console card (masked only). */
export type ServerSecretStatus = {
  set: boolean;
  prefix: string;
  last4: string;
  /** Stripe only: test or live, read from the key's prefix. */
  mode: "Test" | "Live" | null;
  extras: { label: string; set: boolean }[];
  /** Null when the provider has no switch. */
  switchedOn: boolean | null;
  switchLabel: string | null;
  where: string;
  envName: string;
};

/** What the console may know about a server secret: whether it is set, its prefix and last four. Never the key. */
export function serverSecretStatus(key: string, env: Record<string, string | undefined> = process.env): ServerSecretStatus | null {
  const d = isServerSecret(key) ? SERVER_SECRETS[key] : null;
  if (!d) return null;
  const v = (env[d.env] ?? "").trim();
  const set = v.length >= 8;
  const prefix = set ? (PREFIXES.find((p) => v.startsWith(p)) ?? "") : "";
  const mode = d.key === "Stripe" && set ? (/^(sk|rk)_test_/.test(v) ? "Test" : "Live") : null;
  return {
    set, prefix, last4: set ? v.slice(-4) : "", mode,
    extras: d.extras.map((x) => ({ label: x.label, set: !!env[x.env]?.trim() })),
    switchedOn: d.switch ? env[d.switch.env] === d.switch.on : null, switchLabel: d.switch?.label ?? null,
    where: d.where, envName: d.env,
  };
}

/** The key itself, for the check only. Server code; never returned to a caller outside this module. */
const secretOf = (key: string, env: Record<string, string | undefined> = process.env) => (env[SERVER_SECRETS[key].env] ?? "").trim();

/** The answer to checking a server secret: works, or refused (wrong key) versus couldn't be checked. */
export type ServerSecretCheck = { ok: true; note: string } | { ok: false; refused: boolean; reason: string };
const TIMEOUT_MS = 10_000;
const clip = (s: string, n = 300) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/** Checks the server secret with its provider. Null when the key isn't set. The answer never contains the key. */
export async function checkServerSecret(key: string, env: Record<string, string | undefined> = process.env): Promise<ServerSecretCheck | null> {
  if (!isServerSecret(key)) return null;
  const d = SERVER_SECRETS[key];
  const secret = secretOf(key, env);
  if (secret.length < 8) return null;
  const http: Http = getCatalogHttp() ?? ((url, init) => fetch(url, init));
  const name = d.key === "Stripe" ? "Stripe" : "Anthropic";
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try {
    return { ok: true, note: clip((await d.check(secret, ac.signal, http)).split(secret).join("[key]")) };
  } catch (e) {
    const kind = e instanceof ProviderError ? e.kind : "network";
    if (kind === "auth") return { ok: false, refused: true, reason: `${name} refused this key. Copy a new one from ${name}’s API settings and put it in ${d.where} as ${d.env}.` };
    if (kind === "rate_limited") return { ok: false, refused: false, reason: `${name} is busy right now, so the key couldn’t be checked. Try again in a minute.` };
    if (kind === "timeout") return { ok: false, refused: false, reason: `${name} took too long to answer, so the key couldn’t be checked. Try again in a minute.` };
    // failOn reports every other answer as "server" with its status: a 5xx is the provider's own problem, a 4xx means
    // the provider didn't take the key (wrong kind of key, or the account can't use this API).
    const status = Number(/answered (\d{3})/.exec(e instanceof Error ? e.message : "")?.[1] ?? 0);
    if (status >= 500) return { ok: false, refused: false, reason: `${name} had a problem on their side (error ${status}), so the key couldn’t be checked. Try again in a few minutes.` };
    if (status >= 400) return { ok: false, refused: true, reason: `${name} didn’t accept this key (error ${status}). Copy a new one from ${name}’s API settings and put it in ${d.where} as ${d.env}.` };
    return { ok: false, refused: false, reason: `We couldn’t reach ${name} to check the key. Try again in a minute.` };
  } finally {
    clearTimeout(timer);
  }
}

/** Records a check against the key's last four, so a key changed in Cloudflare starts unchecked. */
export async function recordServerSecretCheck(q: Queryable, key: string, r: ServerSecretCheck, env: Record<string, string | undefined> = process.env): Promise<void> {
  // A check that never reached the provider says nothing about the key: keep the last real answer.
  if (!r.ok && !r.refused) return;
  const last4 = secretOf(key, env).slice(-4);
  await q.query(`update integrations.providers set server_checked_at = now(), server_check_ok = $2, server_check_note = $3, server_check_last4 = $4
    where key = $1`, [key, r.ok, clip(r.ok ? r.note : r.reason), last4.length === 4 ? last4 : null]);
}

/** The last saved check result, or null if never checked. */
export type StoredServerCheck = { ok: boolean; note: string; at: Date } | null;

/** The last recorded check, only if it was for the key set now. */
export async function storedServerSecretCheck(q: Queryable, key: string, env: Record<string, string | undefined> = process.env): Promise<StoredServerCheck> {
  const r = (await q.query<{ server_checked_at: Date | null; server_check_ok: boolean | null; server_check_note: string | null; server_check_last4: string | null }>(
    "select server_checked_at, server_check_ok, server_check_note, server_check_last4 from integrations.providers where key = $1", [key])).rows[0];
  const now4 = secretOf(key, env).slice(-4);
  if (!r?.server_checked_at || r.server_check_ok == null || !now4 || r.server_check_last4 !== now4) return null;
  return { ok: r.server_check_ok, note: r.server_check_note ?? "", at: r.server_checked_at };
}
