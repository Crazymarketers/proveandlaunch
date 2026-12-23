/**
 * Local intelligence (2026-12-11 follow-up). Before anyone is written, we read recent local news in the business's own
 * country: news about the subject itself, about its industry there, and about the money mood people live in (prices,
 * jobs, the currency, power cuts...). Personas are written with it, so a buyer in Lagos worries about what buyers in
 * Lagos worry about this month, not what a buyer in Ohio would.
 *
 * Headlines come through the data facade (local_news), which never names the provider. Everything returned is untrusted
 * text: it is normalised, instruction-like sentences are removed, and only titles, short snippets, dates and links are
 * kept. Nothing about the business leaves us except a few words of its offer and the country's name.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";
import { data as Data, ProviderUnavailable, ProviderError } from "@/platform/integrations";
import { cleanText, neutralize } from "@/shared/security/prompt-guard";
import { keywords } from "./evidence";
import { localeFor } from "./discussions";
import type { UseCase } from "./use-case";

/** One local news headline used as research evidence. */
export type LocalHeadline = { title: string; url: string; publishedAt: string | null; snippet: string };
/** What we read in the business's country. `themes` are the money-mood topics the headlines keep coming back to. */
export type LocalContext = { country: string | null; code: string | null; language: string | null; headlines: LocalHeadline[]; themes: LocalTheme[] };

/** The local themes research reads news on. */
export const LOCAL_THEMES = ["prices", "currency", "jobs", "regulation", "power", "security", "technology", "spending"] as const;
/** One local theme. */
export type LocalTheme = (typeof LOCAL_THEMES)[number];
/** How each theme reads on screen and in a persona. */
export const LOCAL_THEME_LABELS: Record<LocalTheme, string> = {
  prices: "rising prices", currency: "the currency", jobs: "jobs and pay", regulation: "new rules and regulation", power: "power and fuel supply",
  security: "safety and security", technology: "technology and AI", spending: "how people are spending",
};
const THEME_WORDS: Record<LocalTheme, RegExp> = {
  prices: /\b(inflation|prices?|cost of living|price hike|expensive|tariffs?|fuel price|petrol price|food prices?)\b/i,
  currency: /\b(naira|cedi|rand|shilling|rupee|pound|euro|peso|real|exchange rate|devaluation|forex|fx)\b/i,
  jobs: /\b(jobs?|unemployment|layoffs?|hiring|wages?|salar(?:y|ies)|minimum wage|strike)\b/i,
  regulation: /\b(regulat\w*|law|bill|policy|tax(?:es)?|levy|ban|compliance|licen[cs]e|government)\b/i,
  power: /\b(power cuts?|electricity|blackouts?|load ?shedding|grid|diesel|fuel scarcity|energy)\b/i,
  security: /\b(security|crime|fraud|scam|theft|kidnap\w*|cyber ?attack|data breach)\b/i,
  technology: /\b(ai|artificial intelligence|digital|startup|fintech|tech|app|online)\b/i,
  spending: /\b(consumer spending|retail sales|shoppers|demand|sales (?:rose|fell)|black friday|festive)\b/i,
};
/** Most headlines kept. */
export const MAX_HEADLINES = 8;
/** Headlines older than this many days are left out when we know their date. */
export const FRESH_DAYS = 120;

/** Country-code top-level domains we prefer for a country's news (a local outlet over a global one). */
const TLD: Record<string, RegExp> = {
  NG: /\.ng$/, GH: /\.gh$/, KE: /\.ke$/, ZA: /\.za$/, GB: /\.uk$/, CA: /\.ca$/, AU: /\.au$/, NZ: /\.nz$/, IE: /\.ie$/, IN: /\.in$/,
  AE: /\.ae$/, SG: /\.sg$/, DE: /\.de$/, FR: /\.fr$/, ES: /\.es$/, MX: /\.mx$/, BR: /\.br$/, PT: /\.pt$/, NL: /\.nl$/, IT: /\.it$/,
};

const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);
/** Untrusted text made safe: normalised, instruction-like sentences gone, links and emails gone. */
const safe = (s: string | null | undefined, n: number) =>
  cut(neutralize(cleanText(s ?? "", 1500)).text.replace(/\b(?:https?:\/\/|www\.)\S+/gi, "").replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "").replace(/\s+/g, " ").trim(), n);

/** Up to 3 short searches: the subject in the country, its industry there, and the money mood (business or household). */
export function localQueries(u: Pick<UseCase, "offer" | "market">, industries: string[]): string[] {
  const subject = keywords(u.offer, 3).join(" ");
  const industry = industries[0] ? cut(industries[0], 40) : "";
  const mood = u.market === "b2c" ? "cost of living consumers" : "small businesses economy";
  return [...new Set([subject, industry && `${industry} industry`, mood].filter((x) => x && x.trim().length >= 3))].slice(0, 3);
}

/** Which money-mood themes a set of headlines keeps coming back to (at least 2 mentions, most first, up to 3). */
export function themesOf(headlines: Pick<LocalHeadline, "title" | "snippet">[]): LocalTheme[] {
  const n = new Map<LocalTheme, number>();
  for (const h of headlines) for (const t of LOCAL_THEMES) if (THEME_WORDS[t].test(`${h.title} ${h.snippet}`)) n.set(t, (n.get(t) ?? 0) + 1);
  return [...n.entries()].filter(([, c]) => c >= 2).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([t]) => t);
}

const days = (iso: string) => (Date.now() - Date.parse(`${iso}T00:00:00Z`)) / 86_400_000;
const host = (u: string) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; } };

/**
 * Keeps usable headlines: https links only, cleaned text, not stale, no repeats (same link or title), local outlets first.
 * Pure, so the rules are tested without the network.
 */
export function keepHeadlines(items: { title: string; url: string | null; at: string | null; snippet?: string }[], code: string | null): LocalHeadline[] {
  const seen = new Set<string>();
  const out: (LocalHeadline & { local: boolean })[] = [];
  for (const x of items) {
    if (!x.url || !/^https:\/\//.test(x.url)) continue;
    const title = safe(x.title, 200);
    if (title.length < 8) continue;
    const at = x.at && /^\d{4}-\d{2}-\d{2}$/.test(x.at) ? x.at : null;
    if (at && days(at) > FRESH_DAYS) continue;
    const key = title.toLowerCase();
    if (seen.has(x.url) || seen.has(key)) continue;
    seen.add(x.url); seen.add(key);
    out.push({ title, url: x.url.slice(0, 500), publishedAt: at, snippet: safe(x.snippet, 300), local: !!(code && TLD[code]?.test(host(x.url))) });
  }
  // Local outlets first, then newest first; the original order breaks ties.
  return out.map((h, i) => ({ h, i })).sort((a, b) => Number(b.h.local) - Number(a.h.local) || (b.h.publishedAt ?? "").localeCompare(a.h.publishedAt ?? "") || a.i - b.i)
    .slice(0, MAX_HEADLINES).map(({ h }) => { const { local, ...rest } = h; void local; return rest; });
}

let fetchNews: (q: Queryable, ask: { kind: "local_news"; query: string; country: string }) => ReturnType<typeof Data.research> = (q, ask) => Data.research(q, ask);
/** Tests only: replace where local news comes from (null puts the data facade back). */
export function setLocalNewsForTests(f: typeof fetchNews | null) { fetchNews = f ?? ((q, ask) => Data.research(q, ask)); }

/**
 * Reads recent local news for an experiment. Never throws for the data source failing or being off: it returns what it
 * could read, possibly nothing. With no country we can tell, it reads nothing rather than fall back to another country.
 */
export async function localPulse(q: Queryable, u: UseCase, locations: string[], industries: string[]): Promise<LocalContext & { failed: boolean }> {
  const where = localeFor([u.country, ...locations]);
  const empty = { country: where.name ?? u.country ?? null, code: where.country, language: where.language, headlines: [], themes: [], failed: false };
  const country = where.name ?? u.country;
  if (!country) return empty;
  const found: { title: string; url: string | null; at: string | null; snippet?: string }[] = [];
  let failed = false;
  for (const query of localQueries(u, industries)) {
    try { found.push(...await fetchNews(q, { kind: "local_news", query, country })); }
    catch (e) { if (!(e instanceof ProviderUnavailable || e instanceof ProviderError)) throw e; failed = true; }
  }
  const headlines = keepHeadlines(found, where.country);
  return { ...empty, country, headlines, themes: themesOf(headlines), failed };
}

/**
 * What the local mood means for a buyer, in plain words, for the basic persona writer. Null when nothing stands out.
 * Business buyers feel it as costs and risk; people buying for themselves feel it as their own money.
 */
export function moodObjection(l: LocalContext | null | undefined, market: UseCase["market"]): string | null {
  if (!l?.country || !l.themes.length) return null;
  const where = l.country;
  const b2c = market === "b2c";
  switch (l.themes[0]) {
    case "prices": return b2c ? `Prices keep rising in ${where}, so every new cost gets questioned` : `Costs are rising for businesses in ${where}, so new spending needs a fast payback`;
    case "currency": return `The currency has been moving in ${where}, so prices in foreign money feel risky`;
    case "jobs": return b2c ? `Worried about jobs and pay in ${where}, so holds on to cash` : `Hiring and pay are under pressure in ${where}, so wants tools that save staff time`;
    case "regulation": return `New rules keep changing in ${where}, so wants to know it stays compliant`;
    case "power": return `Power and fuel supply is unreliable in ${where}, so it must work when the power or internet drops`;
    case "security": return `Fraud and scams are in the news in ${where}, so trust has to be earned first`;
    case "technology": return `Hears a lot about new tech in ${where}, so wants proof this isn't just hype`;
    case "spending": return b2c ? `Spending is careful in ${where} right now, so it has to feel worth it` : `Customers in ${where} are spending carefully, so budgets are tight`;
  }
}
