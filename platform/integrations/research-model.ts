/**
 * The one AI model every research engine uses (ad, idea, reaction and market tests). The super admin enters the key,
 * the address and the model names on the console card "Research AI model". The key lives in the vault like any
 * provider key; the address and names live in integrations.research_model_settings. Engine services hold no key:
 * the research adapters call researchModelCredentials() and send the result with each run (LLM_MODE=app).
 */
import "server-only";
import { z } from "zod";
import type { Queryable } from "@/shared/db/client";
import { SYSTEM_USER_ID, withPlatform } from "@/shared/db/tenant";
import { decryptVault } from "@/shared/security/crypto";
import { workingCiphertext } from "./registry";
import { ProviderError } from "./errors";
import type { Http } from "./adapters/apollo";

/** Vault key name for the research AI model. */
export const RESEARCH_MODEL_KEY = "research_llm";
/** Settings used until the super admin saves their own. */
export const RESEARCH_MODEL_DEFAULTS = { baseUrl: "https://api.openai.com/v1", chatModel: "gpt-4o-mini", embeddingModel: "text-embedding-3-small" } as const;

const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/;
const httpsAddress = (v: string) => {
  try {
    const u = new URL(v);
    return u.protocol === "https:" && !!u.hostname && !u.username && !u.password && !u.search && !u.hash && !/\s/.test(v);
  } catch {
    return false;
  }
};

/** The research model settings form, checked on the server: an https address and safe model names. */
export const ResearchModelSettings = z.object({
  baseUrl: z.string().trim().max(300, "That address is too long.")
    .refine(httpsAddress, "Use the provider’s https address, like https://api.openai.com/v1, with nothing after a ? or #.")
    .transform((v) => v.replace(/\/+$/, "")),
  chatModel: z.string().trim().min(1, "Enter the model name, like gpt-4o-mini.").max(100, "That model name is too long.")
    .regex(MODEL, "Model names only use letters, numbers, dots, dashes, colons, slashes and underscores."),
  embeddingModel: z.string().trim().max(100, "That model name is too long.")
    .refine((v) => v === "" || MODEL.test(v), "Model names only use letters, numbers, dots, dashes, colons, slashes and underscores."),
});
/** Saved research model settings. */
export type ResearchModelSettings = z.infer<typeof ResearchModelSettings>;

/** The saved address and model names (not secret), or null before the first save. Platform transaction only. */
export async function getResearchModelSettings(q: Queryable): Promise<(ResearchModelSettings & { updatedAt: Date }) | null> {
  const r = (await q.query<{ base_url: string; chat_model: string; embedding_model: string; updated_at: Date }>(
    "select base_url, chat_model, embedding_model, updated_at from integrations.research_model_settings where id")).rows[0];
  return r ? { baseUrl: r.base_url, chatModel: r.chat_model, embeddingModel: r.embedding_model, updatedAt: r.updated_at } : null;
}

/** Saves the research model's address and model names (the key goes to the vault separately). */
export async function saveResearchModelSettings(q: Queryable, s: ResearchModelSettings, userId: string): Promise<void> {
  await q.query(`insert into integrations.research_model_settings(id, base_url, chat_model, embedding_model, updated_at, updated_by)
    values (true, $1, $2, $3, now(), $4)
    on conflict (id) do update set base_url = excluded.base_url, chat_model = excluded.chat_model,
      embedding_model = excluded.embedding_model, updated_at = now(), updated_by = excluded.updated_by`,
  [s.baseUrl, s.chatModel, s.embeddingModel, userId]);
}

/**
 * What a research run sends its engine: address, key and model names. Built on the server per run; engines never
 * store it.
 */
export type ResearchModelCredentials = { base_url: string; api_key: string; model: string; embedding_model: string };

/**
 * What a research adapter sends to an engine service as `llm` with each run: decrypted in memory, per call, and
 * never stored, logged or shown. Null until the super admin has saved both the settings and a key.
 */
export async function researchModelCredentials(): Promise<ResearchModelCredentials | null> {
  const found = await withPlatform({ userId: SYSTEM_USER_ID }, async (q) => {
    const settings = await getResearchModelSettings(q);
    const cipher = settings ? await workingCiphertext(q, RESEARCH_MODEL_KEY) : null;
    return settings && cipher ? { settings, cipher } : null;
  });
  if (!found) return null;
  const { settings, cipher } = found;
  return { base_url: settings.baseUrl, api_key: decryptVault(cipher), model: settings.chatModel, embedding_model: settings.embeddingModel };
}

/** The most model names we keep from a provider's list (some list thousands). */
export const MAX_MODEL_OPTIONS = 500;

/**
 * The model names an OpenAI-format provider offers: GET {address}/models, which every such provider answers for free.
 * Names that don't look like model names are dropped (provider data is untrusted). An empty list means the provider
 * answered but lists no models. Throws ProviderError "auth" for a refused key (401 or 403).
 */
export async function fetchModelIds(p: { baseUrl: string; secret: string; signal: AbortSignal; http?: Http }): Promise<string[]> {
  const http: Http = p.http ?? ((url, init) => fetch(url, init));
  let res;
  try { res = await http(`${p.baseUrl.replace(/\/+$/, "")}/models`, { method: "GET", signal: p.signal, headers: { authorization: `Bearer ${p.secret}`, accept: "application/json" } }); }
  catch { if (p.signal.aborted) throw new ProviderError("timeout", "The AI provider took too long to answer"); throw new ProviderError("network", "Could not reach the AI provider"); }
  const text = await res.text();
  if (res.status === 401 || res.status === 403) throw new ProviderError("auth", `AI provider answered ${res.status}`);
  if (res.status === 429) throw new ProviderError("rate_limited", "AI provider is busy");
  if (res.status >= 500) throw new ProviderError("server", `AI provider answered ${res.status}`);
  if (res.status < 200 || res.status >= 300) throw new ProviderError("bad_request", `The AI provider has no model list at this address (answered ${res.status}). Check the address`);
  let ids: string[] = [];
  try { const j = JSON.parse(text) as { data?: { id?: unknown }[] }; ids = (Array.isArray(j.data) ? j.data : []).map((m) => (typeof m?.id === "string" ? m.id : "")); } catch { /* not JSON */ }
  return [...new Set(ids.filter((id) => id.length <= 100 && MODEL.test(id)))].sort().slice(0, MAX_MODEL_OPTIONS);
}

/**
 * Checks a research model key against an OpenAI-format address without spending anything (the free model list).
 * Says whether the chosen model is offered when the list names it. Throws ProviderError "auth" for a refused key.
 */
export async function checkResearchModel(p: { baseUrl: string; chatModel: string; secret: string; signal: AbortSignal; http?: Http }): Promise<string> {
  const ids = await fetchModelIds(p);
  if (!ids.length) return "Key works";
  return ids.includes(p.chatModel) ? `Key works · ${p.chatModel} is available` : `Key works, but ${p.chatModel.slice(0, 100)} isn’t in this provider’s model list`;
}
