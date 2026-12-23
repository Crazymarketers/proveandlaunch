/**
 * The three free government credential sources behind the credentials contract (Hiring pack H4):
 *
 * - NPI registry (CMS NPPES, npiregistry.cms.hhs.gov/api, version 2.1, no key): clinician identity, licence numbers and
 *   states. A registry line is self-reported, so it proves who someone is, not that a licence is active.
 * - OIG exclusion list (LEIE, oig.hhs.gov/exclusions, monthly CSV, no key): people barred from federal health programs.
 *   There is no search API, so the adapter downloads the file and keeps an index in memory for a day.
 * - SAM.gov exclusions (api.sam.gov/entity-information/v4/exclusions, free api.data.gov key sent as X-Api-Key).
 *
 * Field names were written from the public documentation without live access from the build sandbox (2026-12-08):
 * check each source's answer on the first live call (docs/hiring-pack-plan.md, "Owed before go-live").
 * A name-only match is never treated as a firm match: it goes to a person (products/run/hiring/rules.ts).
 */
import { z } from "zod";
import { ProviderError } from "../errors";
import type { Http, HttpResponse } from "./apollo";
import type { CredentialsProvider, ExclusionMatch, PersonQuery, RegistryRecord } from "../ports/credentials";

const NPPES_URL = "https://npiregistry.cms.hhs.gov/api/";
const LEIE_URL = "https://oig.hhs.gov/exclusions/downloadables/UPDATED.csv";
const SAM_URL = "https://api.sam.gov/entity-information/v4/exclusions";
/** The OIG file is replaced monthly; re-reading it once a day is plenty. */
const LEIE_TTL_MS = 24 * 60 * 60 * 1000;
/** The OIG file is about 15 MB; anything far larger is refused rather than held in memory. */
const LEIE_MAX_BYTES = 60 * 1024 * 1024;

const fetchHttp: Http = (url, init) => fetch(url, init) as never;
const norm = (s: string | null | undefined) => (s ?? "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toUpperCase().replace(/[^A-Z]/g, "");
const ymd = (s: string | null | undefined): string | null => {
  const t = (s ?? "").trim();
  if (/^\d{8}$/.test(t) && t !== "00000000") return `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}`;
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(t);
  if (m) return `${m[3]}-${m[1]}-${m[2]}`;
  return /^\d{4}-\d{2}-\d{2}/.test(t) ? t.slice(0, 10) : null;
};
function retryAfter(res: HttpResponse): number | undefined {
  const s = Number(res.headers.get("retry-after"));
  return Number.isFinite(s) && s > 0 ? Math.min(s, 120) * 1000 : undefined;
}

/** One GET with the shared error mapping: 401/403 auth, 429 rate limited, 5xx server, other 4xx bad request. */
async function get(http: Http, source: string, url: string, headers: Record<string, string>, signal: AbortSignal): Promise<HttpResponse> {
  let res: HttpResponse;
  try { res = await http(url, { method: "GET", headers: { accept: "application/json, text/csv", ...headers }, signal }); }
  catch (e) {
    if (signal.aborted) throw new ProviderError("timeout", "Request cancelled after the time limit");
    throw e instanceof ProviderError ? e : new ProviderError("network", `Could not reach ${source}`);
  }
  if (res.status >= 200 && res.status < 300) return res;
  const msg = `${source} ${res.status}`;
  if (res.status === 401 || res.status === 403) throw new ProviderError("auth", msg);
  if (res.status === 429) throw new ProviderError("rate_limited", msg, retryAfter(res));
  if (res.status >= 500) throw new ProviderError("server", msg);
  throw new ProviderError("bad_request", msg);
}
async function json(res: HttpResponse, source: string): Promise<unknown> {
  try { return JSON.parse(await res.text()); } catch { throw new ProviderError("server", `${source} sent an unreadable answer`); }
}

// ---------- NPI registry ----------
const NppesResult = z.object({
  number: z.coerce.string(),
  enumeration_type: z.string().optional(),
  basic: z.object({ first_name: z.string().optional(), last_name: z.string().optional(), organization_name: z.string().optional(), status: z.string().optional() }).passthrough(),
  taxonomies: z.array(z.object({ code: z.string().optional(), desc: z.string().optional(), primary: z.boolean().optional(), state: z.string().nullable().optional(), license: z.string().nullable().optional() }).passthrough()).default([]),
}).passthrough();
const NppesResponse = z.object({ result_count: z.number().optional(), results: z.array(z.unknown()).default([]), Errors: z.array(z.object({ description: z.string().optional() }).passthrough()).optional() }).passthrough();

/** Turns one registry answer into our records (individuals only), skipping lines that don't parse. */
export function parseNppes(raw: unknown): RegistryRecord[] {
  const r = NppesResponse.safeParse(raw);
  if (!r.success) throw new ProviderError("server", "NPI registry sent an unexpected answer");
  if (r.data.Errors?.length) throw new ProviderError("bad_request", "NPI registry refused the search");
  return r.data.results.flatMap((x) => {
    const p = NppesResult.safeParse(x);
    if (!p.success || (p.data.enumeration_type && p.data.enumeration_type !== "NPI-1")) return [];
    const b = p.data.basic;
    return [{
      npi: p.data.number, name: [b.first_name, b.last_name].filter(Boolean).join(" ").trim(), active: (b.status ?? "A") === "A",
      licenses: p.data.taxonomies.map((t) => ({ state: t.state?.trim().toUpperCase() || null, number: t.license?.trim() || null, taxonomy: t.desc ?? t.code ?? "", primary: !!t.primary })),
    }];
  });
}

/** NPI registry adapter: by NPI when known, otherwise by first and last name (and state). Up to 10 people. */
export function nppesAdapter(o: { http?: Http } = {}): CredentialsProvider {
  const http = o.http ?? fetchHttp;
  return {
    async lookupProvider(who, { signal }) {
      const p = new URLSearchParams({ version: "2.1", limit: "10" });
      if (who.npi) p.set("number", who.npi);
      else { p.set("first_name", who.firstName); p.set("last_name", who.lastName); p.set("enumeration_type", "NPI-1"); if (who.state) p.set("state", who.state); }
      return parseNppes(await json(await get(http, "NPI registry", `${NPPES_URL}?${p}`, {}, signal), "NPI registry"));
    },
    async checkExclusion() { throw new ProviderError("unsupported", "Not supported: checkExclusion"); },
  };
}

// ---------- OIG exclusion list (LEIE) ----------
/** Splits CSV text into rows of fields (RFC 4180 quoting). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], field = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false; } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; row.push(field); rows.push(row); row = []; field = ""; }
    else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows;
}

type LeieEntry = { name: string; npi: string | null; state: string | null; excludedOn: string | null; reason: string | null; key: string };
/** An index of the OIG file: by NPI and by LAST|FIRST, without reinstated entries. */
export type LeieIndex = { byNpi: Map<string, LeieEntry[]>; byName: Map<string, LeieEntry[]>; listDate: string | null };

/** Builds the index from the file's text. Columns are read by header name, so a reordered file still works. */
export function indexLeie(text: string): LeieIndex {
  const rows = parseCsv(text);
  const head = (rows.shift() ?? []).map((h) => h.trim().toUpperCase());
  const col = (n: string) => head.indexOf(n);
  const [LAST, FIRST, MID, NPI, STATE, TYPE, DATE, REIN] = ["LASTNAME", "FIRSTNAME", "MIDNAME", "NPI", "STATE", "EXCLTYPE", "EXCLDATE", "REINDATE"].map(col);
  if (LAST < 0 || FIRST < 0 || DATE < 0) throw new ProviderError("server", "OIG exclusion list has an unexpected layout");
  const idx: LeieIndex = { byNpi: new Map(), byName: new Map(), listDate: null };
  let latest = "";
  for (const r of rows) {
    if (r.length < head.length - 2 || !r[LAST]?.trim()) continue;
    if (REIN >= 0 && ymd(r[REIN])) continue;  // reinstated
    const excludedOn = ymd(r[DATE]);
    if (excludedOn && excludedOn > latest) latest = excludedOn;
    const npi = NPI >= 0 && /^\d{10}$/.test(r[NPI]?.trim() ?? "") && r[NPI].trim() !== "0000000000" ? r[NPI].trim() : null;
    const e: LeieEntry = { name: [r[FIRST], MID >= 0 ? r[MID] : "", r[LAST]].map((s) => (s ?? "").trim()).filter(Boolean).join(" "), npi,
      state: STATE >= 0 ? r[STATE]?.trim().toUpperCase() || null : null, excludedOn, reason: TYPE >= 0 ? r[TYPE]?.trim() || null : null, key: `${norm(r[LAST])}|${norm(r[FIRST])}` };
    if (npi) idx.byNpi.set(npi, [...(idx.byNpi.get(npi) ?? []), e]);
    idx.byName.set(e.key, [...(idx.byName.get(e.key) ?? []), e]);
  }
  idx.listDate = latest || null;
  return idx;
}

/** Looks one person up in the index: NPI first (firm), then last and first name (needs a person to check). */
export function matchLeie(idx: LeieIndex, who: PersonQuery): ExclusionMatch[] {
  const strip = (e: LeieEntry) => ({ name: e.name, npi: e.npi, state: e.state, excludedOn: e.excludedOn, reason: e.reason });
  if (who.npi) {
    const firm = idx.byNpi.get(who.npi) ?? [];
    if (firm.length) return firm.map((e) => ({ ...strip(e), matchedOn: "npi" as const }));
  }
  return (idx.byName.get(`${norm(who.lastName)}|${norm(who.firstName)}`) ?? [])
    .filter((e) => !(who.npi && e.npi && e.npi !== who.npi))  // a different NPI is a different person
    .map((e) => ({ ...strip(e), matchedOn: "name" as const }));
}

/** OIG exclusion list adapter. Downloads the monthly file at most once a day per server instance. */
export function leieAdapter(o: { http?: Http; now?: () => number } = {}): CredentialsProvider {
  const http = o.http ?? fetchHttp;
  const now = o.now ?? Date.now;
  let cache: { at: number; idx: LeieIndex } | null = null;
  async function load(signal: AbortSignal): Promise<LeieIndex> {
    if (cache && now() - cache.at < LEIE_TTL_MS) return cache.idx;
    const res = await get(http, "OIG exclusion list", LEIE_URL, { accept: "text/csv" }, signal);
    const size = Number(res.headers.get("content-length"));
    if (Number.isFinite(size) && size > LEIE_MAX_BYTES) throw new ProviderError("server", "OIG exclusion list is larger than expected");
    const text = await res.text();
    if (text.length > LEIE_MAX_BYTES) throw new ProviderError("server", "OIG exclusion list is larger than expected");
    cache = { at: now(), idx: indexLeie(text) };
    return cache.idx;
  }
  return {
    async lookupProvider() { throw new ProviderError("unsupported", "Not supported: lookupProvider"); },
    async checkExclusion(who, { signal }) {
      const idx = await load(signal);
      return { matches: matchLeie(idx, who), listDate: idx.listDate };
    },
  };
}

// ---------- SAM.gov exclusions ----------
const SamEntity = z.object({
  exclusionIdentification: z.object({ firstName: z.string().nullable().optional(), middleName: z.string().nullable().optional(), lastName: z.string().nullable().optional(),
    entityName: z.string().nullable().optional(), npi: z.union([z.string(), z.array(z.string())]).nullable().optional() }).passthrough().optional(),
  exclusionDetails: z.object({ exclusionType: z.string().nullable().optional(), excludingAgencyName: z.string().nullable().optional() }).passthrough().optional(),
  exclusionActions: z.object({ listOfActions: z.array(z.object({ activateDate: z.string().nullable().optional(), terminationDate: z.string().nullable().optional(),
    recordStatus: z.string().nullable().optional() }).passthrough()).optional() }).passthrough().optional(),
  exclusionAddress: z.object({ stateOrProvinceCode: z.string().nullable().optional() }).passthrough().optional(),
}).passthrough();
const SamResponse = z.object({ totalRecords: z.number().optional(), excludedEntity: z.array(z.unknown()).default([]) }).passthrough();

/** Turns a SAM.gov answer into matches for this person: active records only; a different NPI is a different person. */
export function parseSam(raw: unknown, who: PersonQuery): ExclusionMatch[] {
  const r = SamResponse.safeParse(raw);
  if (!r.success) throw new ProviderError("server", "SAM.gov sent an unexpected answer");
  const want = `${norm(who.lastName)}|${norm(who.firstName)}`;
  return r.data.excludedEntity.flatMap((x) => {
    const p = SamEntity.safeParse(x);
    if (!p.success) return [];
    const id = p.data.exclusionIdentification ?? {};
    const action = p.data.exclusionActions?.listOfActions?.[0];
    if (action?.recordStatus && !/^active$/i.test(action.recordStatus)) return [];
    const npis = (Array.isArray(id.npi) ? id.npi : id.npi ? [id.npi] : []).map((n) => n.trim()).filter((n) => /^\d{10}$/.test(n));
    if (who.npi && npis.length && !npis.includes(who.npi)) return [];
    const byNpi = !!who.npi && npis.includes(who.npi);
    if (!byNpi && `${norm(id.lastName)}|${norm(id.firstName)}` !== want) return [];
    return [{ name: [id.firstName, id.middleName, id.lastName].filter(Boolean).join(" ") || id.entityName || "", npi: npis[0] ?? null,
      state: p.data.exclusionAddress?.stateOrProvinceCode?.toUpperCase() || null, excludedOn: ymd(action?.activateDate),
      reason: [p.data.exclusionDetails?.exclusionType, p.data.exclusionDetails?.excludingAgencyName].filter(Boolean).join(" · ") || null,
      matchedOn: byNpi ? ("npi" as const) : ("name" as const) }];
  });
}

/** SAM.gov exclusions adapter: searches by the person's full name; the key goes in a header, never the URL. */
export function samAdapter(o: { apiKey: () => Promise<string>; http?: Http }): CredentialsProvider {
  const http = o.http ?? fetchHttp;
  return {
    async lookupProvider() { throw new ProviderError("unsupported", "Not supported: lookupProvider"); },
    async checkExclusion(who, { signal }) {
      const p = new URLSearchParams({ exclusionName: `${who.firstName} ${who.lastName}`.trim(), size: "10" });
      const res = await get(http, "SAM.gov", `${SAM_URL}?${p}`, { "x-api-key": await o.apiKey() }, signal);
      return { matches: parseSam(await json(res, "SAM.gov"), who), listDate: null };
    },
  };
}

/** Checks a SAM.gov key with a one-result search (free). */
export async function checkSamKey(secret: string, signal: AbortSignal, http?: Http): Promise<string> {
  await get(http ?? fetchHttp, "SAM.gov", `${SAM_URL}?${new URLSearchParams({ exclusionName: "key check", size: "1" })}`, { "x-api-key": secret }, signal);
  return "Key works";
}

/** The demo source: no live lookup, so nothing found and nothing proven (the facade reports it as a demo check). */
export const mockCredentials: CredentialsProvider = {
  async lookupProvider() { return []; },
  async checkExclusion() { return { matches: [], listDate: null }; },
};
