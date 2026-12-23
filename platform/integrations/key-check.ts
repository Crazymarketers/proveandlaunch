/**
 * Checks provider keys with the provider itself, for the super admin console only (it names the provider). Each check is
 * the adapter's free sign-in or balance read: no credits, no lookups, nothing sent. The key is never logged, stored by
 * this file or put in the answer; the answer is our own plain sentence.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";
import { decryptVault } from "@/shared/security/crypto";
import { checkKeyWith, getAdapter, getCatalogHttp } from "./catalog";
import { ProviderError } from "./errors";
import { workingCiphertext } from "./registry";
import { checkResearchModel, fetchModelIds } from "./research-model";
import { assistantTool, checkAssistantKey } from "./assistant-tools";


/** A key check's answer: ok with a note, or refused/unconfirmed with a reason. */
export type KeyCheck = { ok: true; note: string } | { ok: false; refused: boolean; reason: string };

const TIMEOUT_MS = 10_000;
const clip = (s: string, n = 300) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/**
 * Checks a partner key with the partner using a free call (sign-in or balance read, never a paid lookup). Tells a
 * refused key apart from one that couldn't be checked, so a busy partner never blocks saving a good key.
 */
export async function checkProviderKey(key: string, secret: string): Promise<KeyCheck> {
  const name = nameOf(key);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try {
    // The personal assistant's tools have no adapter yet: their free check lives in assistant-tools.ts.
    const note = assistantTool(key) ? await checkAssistantKey(key, secret.trim(), ac.signal) : await checkKeyWith(key, secret.trim(), ac.signal);
    return { ok: true, note: clip(note.split(secret).join("[key]")) };
  } catch (e) {
    return explain(name, e, secret);
  } finally {
    clearTimeout(timer);
  }
}

/** The research AI model's key, at the address it will be used with (no adapter: any OpenAI-format provider). */
export async function checkResearchModelKey(baseUrl: string, chatModel: string, secret: string): Promise<KeyCheck> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try {
    return { ok: true, note: clip(await checkResearchModel({ baseUrl, chatModel, secret: secret.trim(), signal: ac.signal, http: getCatalogHttp() })) };
  } catch (e) {
    return explain("the AI provider", e, secret);
  } finally {
    clearTimeout(timer);
  }
}

/** The models the research AI provider offers with this key, for the console's model pickers. Nothing is saved. */
export async function listResearchModels(baseUrl: string, secret: string): Promise<{ ok: true; models: string[] } | { ok: false; reason: string }> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try {
    return { ok: true, models: await fetchModelIds({ baseUrl, secret: secret.trim(), signal: ac.signal, http: getCatalogHttp() }) };
  } catch (e) {
    const r = explain("the AI provider", e, secret);
    return { ok: false, reason: r.ok ? "" : r.reason };
  } finally {
    clearTimeout(timer);
  }
}

/** Our plain words for a failed provider call, e.g. a sync refused with the saved key. */
export const explainFailure = (key: string, e: unknown): KeyCheck => explain(nameOf(key), e);

/** The provider's name for our messages: the adapter's, an assistant tool's, or the key itself. */
const nameOf = (key: string): string => getAdapter(key)?.displayName ?? assistantTool(key)?.name ?? key;

function explain(name: string, e: unknown, secret?: string): KeyCheck {
  const raw = e instanceof ProviderError ? (secret ? e.message.split(secret).join("[key]") : e.message) : "";
  const kind = e instanceof ProviderError ? e.kind : "network";
  const N = name.charAt(0).toUpperCase() + name.slice(1);
  const later = "You can still connect the key now and check it again later.";
  // The account is out of credits or balance (402, or the adapter says so): the key itself is fine, so it isn't a
  // refusal. Lusha and Treg report 402 as "auth" and TheirStack as "server"; each lands here before those branches.
  if ((kind === "auth" || kind === "server") && (/out of credits/i.test(raw) || /^\w+ (answered )?402\b/.test(raw)))
    return { ok: false, refused: false, reason: `${N} accepted the key, but the account is out of credits. Top it up with ${name}, then check again. ${later}` };
  if (kind === "auth") {
    // Apollo answers 403 to a real key that isn't a master key; searches and balance reads need a master key.
    if (name === "Apollo" && /\b403\b/.test(raw)) return { ok: false, refused: true, reason: "Apollo knows this key, but it isn’t a master key. Make a master key in Apollo’s API settings and paste that." };
    // Lusha answers 403 when the account is inactive or its plan has no API access: a new key won't help.
    if (name === "Lusha" && /\b403\b/.test(raw)) return { ok: false, refused: true, reason: "Lusha knows this key, but the account can’t use the API (it’s inactive, or the plan has no API access). Ask Lusha to switch on API access, then check again." };
    // OAuth apps (Google, Microsoft, RingCentral): the adapter's message already says what to fix (client ID or secret).
    if (/refused the app/.test(raw)) return { ok: false, refused: true, reason: clip(raw.replace(/\.$/, "") + ".") };
    return { ok: false, refused: true, reason: `${N} refused this key. Copy it again from ${name}’s API settings and check that it hasn’t been deleted.` };
  }
  if (kind === "unsupported") return { ok: false, refused: false, reason: `${N} has no key check yet. ${later}` };
  if (kind === "rate_limited") {
    // The adapter turns a spent daily or hourly allowance into a long wait; "try again in a minute" would be wrong then.
    const wait = e instanceof ProviderError ? e.retryAfterMs ?? 0 : 0;
    if (wait >= 3_600_000) return { ok: false, refused: false, reason: `${N} has used up today’s API requests for this account, so the key couldn’t be checked. It resets within a day. ${later}` };
    if (wait >= 600_000) return { ok: false, refused: false, reason: `${N} has used up this hour’s API requests for this account, so the key couldn’t be checked. Try again later. ${later}` };
    return { ok: false, refused: false, reason: `${N} is busy right now, so the key couldn’t be checked. Try again in a minute. ${later}` };
  }
  if (kind === "bad_request" && raw && !/^\w+ (answered )?\d{3}/.test(raw)) return { ok: false, refused: false, reason: clip(`${raw.replace(/\.$/, "")}.`) };
  if (kind === "timeout") return { ok: false, refused: false, reason: `${N} took too long to answer, so the key couldn’t be checked. Try again in a minute. ${later}` };
  if (kind === "server") {
    const code = /\b(5\d\d)\b/.exec(raw)?.[1];
    return { ok: false, refused: false, reason: `${N} had a problem on their side${code ? ` (error ${code})` : ""}, so the key couldn’t be checked. Try again in a few minutes. ${later}` };
  }
  if (kind === "bad_request") {
    // Any other 4xx on a free account read means the provider didn't take what was pasted: treat it as refused.
    const code = /\b(4\d\d)\b/.exec(raw)?.[1];
    return { ok: false, refused: true, reason: `${N} didn’t accept this key${code ? ` (error ${code})` : ""}. Check that you copied the API key itself, not an account or app ID, from ${name}’s API settings.` };
  }
  return { ok: false, refused: false, reason: `We couldn’t reach ${name} to check the key. Try again in a minute. ${later}` };
}

/** Checks the key in use (from the vault). Null when there is no working key. */
export async function checkStoredKey(q: Queryable, key: string): Promise<KeyCheck | null> {
  const c = await workingCiphertext(q, key);
  if (!c) return null;
  return checkProviderKey(key, decryptVault(c));
}

/** Records a check on the provider's newest working key, so the console shows green or red after a reload. */
export async function recordKeyCheck(q: Queryable, key: string, r: KeyCheck): Promise<void> {
  // A check that never reached the provider says nothing about the key: keep the last real answer.
  if (!r.ok && !r.refused) return;
  await q.query(`update integrations.provider_keys set checked_at = now(), check_ok = $2, check_note = $3
    where id = (select k.id from integrations.provider_keys k join integrations.providers p on p.id = k.provider_id
      where p.key = $1 and (k.revoked_at is null or k.revoked_at > now()) order by k.created_at desc limit 1)`,
  [key, r.ok, clip(r.ok ? r.note : r.reason)]);
}
