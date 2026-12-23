/**
 * Evidence gathering for the research layer: each source turns the brief and audience into a few dated, linked items
 * (web, papers, the business's own outcomes, public figures) that personas and engines cite as E1, E2...
 */

import "server-only";
import type { Queryable } from "@/shared/db/client";
import { data as Data } from "@/platform/integrations";
import { audienceFacts, type AudienceFacts } from "@/products/launch/sales";
type Count = AudienceFacts["outcomes"][number];
import type { Audience, ExperimentInputs, ModelType } from "./types";

/**
 * Evidence gathered before every run: market data from the open web, academic papers, competitor news and the business's
 * own sales history (anonymised counts). Each source is stored with its link and dates, numbered E1, E2..., so every
 * claim in a result can point at one.
 *
 * Sources are a registry: model threads add their own (the Market model's public figures, say) with
 * registerEvidenceSource. A source that fails is skipped; the run goes ahead on what the others found.
 *
 * Privacy: search queries are built from the audience (industries, job titles, locations) and a few words of the brief,
 * capped at 120 characters. The brief itself, and anything from the CRM, never leaves us.
 */

export type EvidenceKind = "web" | "document" | "dataset" | "business_data";
/** One evidence item before it's stored. */
export type EvidenceDraft = { source: string; kind: EvidenceKind; title: string; url: string | null; snippet: string; publishedAt: string | null };
/** What a source may use to gather evidence for one experiment. */
export type GatherCtx = { q: Queryable; tenantId: string; modelType: ModelType; brief: string; audience: Audience; inputs: ExperimentInputs; competitors: string[] };
/** A named evidence source. */
export type EvidenceSource = { key: string; gather: (c: GatherCtx) => Promise<EvidenceDraft[]> };

/** Most items kept from one source. */
export const PER_SOURCE = 8;
/** Most items kept for one experiment. */
export const MAX_EVIDENCE = 40;

const STOP = new Set("about after again against their there these those which while would could should other every where being having because without within through before under small large first think thing things people really business businesses company companies product products service services offer customers customer price prices".split(" "));
const cut = (s: string, n: number) => s.replace(/\s+/g, " ").trim().slice(0, n).trim();

/** A few distinctive words from the brief: what a search engine needs, without sending the brief itself. */
export function keywords(brief: string, n = 4): string[] {
  const seen = new Set<string>();
  for (const w of brief.toLowerCase().replace(/[^a-z0-9\s-]/g, " ").split(/\s+/)) {
    if (w.length >= 5 && !STOP.has(w) && !/^\d+$/.test(w)) seen.add(w);
    if (seen.size >= n) break;
  }
  return [...seen];
}
/** The web search query for market evidence, from the brief and audience. */
export function marketQuery(c: Pick<GatherCtx, "brief" | "audience">): string {
  const a = c.audience;
  return cut([a.industries[0] ?? "", "market size trends", keywords(c.brief, 3).join(" "), a.locations[0] ?? ""].join(" "), 120);
}
/** The search query for research papers, from the brief and audience. */
export function papersQuery(c: Pick<GatherCtx, "brief" | "audience">): string {
  const a = c.audience;
  return cut([keywords(c.brief, 3).join(" "), a.industries[0] ?? "", "adoption buyer behaviour"].join(" "), 120);
}

const fromItems = (source: string, kind: EvidenceKind, items: { title: string; url: string | null; at: string | null; snippet?: string }[]): EvidenceDraft[] =>
  items.filter((x) => x.url).slice(0, PER_SOURCE).map((x) => ({ source, kind, title: cut(x.title, 300), url: x.url, snippet: cut(x.snippet ?? "", 600), publishedAt: x.at }));

const counts = (xs: Count[]) => xs.map((x) => `${x.label} (${x.n})`).join(", ");
const OUTCOME: Record<string, string> = { interested: "interested", too_expensive: "too expensive", not_now: "not now", wrong_fit: "wrong fit" };

/** The business's own sales history as evidence items: counts only, no names, no links. */
export function factsAsEvidence(f: AudienceFacts): EvidenceDraft[] {
  if (!f.leads && !f.outcomes.length) return [];
  const item = (title: string, snippet: string): EvidenceDraft => ({ source: "business_data", kind: "business_data", title, url: null, snippet: cut(snippet, 600), publishedAt: null });
  const out = [item("Your sales history (last 12 months)", `${f.leads} leads worked, ${f.won} won, ${f.lost} lost.`)];
  if (f.outcomes.length) out.push(item("Your call and email outcomes", f.outcomes.map((o) => `${OUTCOME[o.label] ?? o.label}: ${o.n}`).join(", ") + "."));
  if (f.wonBy.industry.length || f.wonBy.sizeBand.length || f.wonBy.title.length)
    out.push(item("Who you win with", [f.wonBy.industry.length && `Industries: ${counts(f.wonBy.industry)}`, f.wonBy.sizeBand.length && `Company sizes: ${counts(f.wonBy.sizeBand)}`,
      f.wonBy.title.length && `Job titles: ${counts(f.wonBy.title)}`].filter(Boolean).join(". ") + "."));
  if (f.lostBy.industry.length || f.lostBy.sizeBand.length || f.lostBy.title.length)
    out.push(item("Who you lose", [f.lostBy.industry.length && `Industries: ${counts(f.lostBy.industry)}`, f.lostBy.sizeBand.length && `Company sizes: ${counts(f.lostBy.sizeBand)}`,
      f.lostBy.title.length && `Job titles: ${counts(f.lostBy.title)}`].filter(Boolean).join(". ") + "."));
  if (f.lostReasons.length) out.push(item("Why deals were lost", counts(f.lostReasons) + "."));
  return out;
}

/** The built-in evidence sources. */
export const BUILT_IN: EvidenceSource[] = [
  { key: "market", gather: async (c) => fromItems("market", "web", await Data.research(c.q, { kind: "web", query: marketQuery(c) })) },
  { key: "academic", gather: async (c) => fromItems("academic", "document", await Data.research(c.q, { kind: "papers", query: papersQuery(c) })) },
  {
    key: "competitor",
    gather: async (c) => {
      const out: EvidenceDraft[] = [];
      for (const domain of c.competitors.slice(0, 5)) {
        const items = await Data.research(c.q, { kind: "news", domain });
        out.push(...fromItems("competitor", "web", items).slice(0, 3).map((x) => ({ ...x, title: cut(`${domain}: ${x.title}`, 300) })));
      }
      return out;
    },
  },
  { key: "business_data", gather: async (c) => factsAsEvidence(await audienceFacts(c.q)) },
];

const extra = new Map<string, EvidenceSource>();
let override: EvidenceSource[] | null = null;

/**
 * Adds a source (another model's data, like public figures). Its items are stored and cited like any other. Model
 * sources run before the built-in ones, so the evidence cap never crowds out the data a model depends on.
 */
export function registerEvidenceSource(s: EvidenceSource): void {
  if (!/^[a-z_]{2,30}$/.test(s.key)) throw new Error("An evidence source key is lowercase, like public_figures");
  extra.set(s.key, s);
}
/** Tests only: replace every source (null puts the normal list back). */
export function setEvidenceSourcesForTests(s: EvidenceSource[] | null) { override = s; }
/** Every evidence source: registered extras, then the built-in ones (or the test override). */
export const evidenceSources = (): EvidenceSource[] => override ?? [...extra.values(), ...BUILT_IN];

const safeUrl = (u: string | null) => { if (!u) return null; try { const x = new URL(u); return x.protocol === "https:" || x.protocol === "http:" ? x.toString().slice(0, 2000) : null; } catch { return null; } };
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const day = (s: string | null) => (s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null);

/**
 * What each source is called on the business's screens. A registered source not listed here is "other sources": a
 * source key can name a provider, so it is never shown.
 */
export const SOURCE_LABELS: Record<string, string> = {
  market: "market news and data", academic: "research papers", competitor: "competitor news", business_data: "your own sales history",
  public_figures: "public figures", media: "your files", local_news: "local news",
};
/** The business-facing name of an evidence source. */
export const sourceLabel = (key: string) => SOURCE_LABELS[key] ?? "other sources";

/**
 * Runs every source, keeps what's usable, drops repeats (same link or title) and caps the total. `onSource` hears how
 * many items each source added (null when it failed), for the live preparation log.
 */
export async function gather(c: GatherCtx, onSource?: (key: string, kept: number | null) => Promise<void>): Promise<{ items: EvidenceDraft[]; failed: string[] }> {
  const items: EvidenceDraft[] = [], failed: string[] = [];
  const seen = new Set<string>();
  for (const s of evidenceSources()) {
    let got: EvidenceDraft[];
    try { got = await s.gather(c); } catch { failed.push(s.key); await onSource?.(s.key, null); continue; }
    const before = items.length;
    for (const x of got) {
      const title = cut(String(x.title ?? "").replace(CONTROL, ""), 300);
      const url = safeUrl(x.url);
      if (!title || (x.kind !== "business_data" && x.kind !== "dataset" && !url)) continue;
      const k = url ?? `${x.source}|${title.toLowerCase()}`;
      if (seen.has(k)) continue;
      seen.add(k);
      items.push({ source: /^[a-z_]{2,30}$/.test(x.source) ? x.source : s.key, kind: x.kind, title, url, snippet: cut(String(x.snippet ?? "").replace(CONTROL, ""), 600), publishedAt: day(x.publishedAt) });
      if (items.length >= MAX_EVIDENCE) { await onSource?.(s.key, items.length - before); return { items, failed }; }
    }
    await onSource?.(s.key, items.length - before);
  }
  return { items, failed };
}
