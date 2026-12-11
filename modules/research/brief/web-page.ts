/**
 * A locked-down reader for public web pages, for filling a research brief from a website address or business name.
 * It runs inside the app (Cloudflare Worker or Node), so production needs no extra service.
 *
 * The address is the business's text, so it is treated as hostile (server-side request forgery, OWASP ASVS 12.6 / 5.2.6):
 * - https only, port 443, no user name or password, a host name with a dot (never an IP address, in any spelling);
 * - names that only mean something inside a network (localhost, .local, .internal...) and our own app's host are refused;
 * - the name is looked up over DNS-over-HTTPS first and every address must be public (no private, loopback,
 *   link-local, carrier-grade NAT, documentation, multicast or reserved ranges); a failed lookup refuses (fails closed);
 * - redirects are followed by hand, at most 3, each checked the same way; HTML or plain text only; at most 1.5 MB read;
 *   8 s per step; no cookies or credentials are sent, only a plain GET with a generic user agent.
 * Residual risk (documented in docs/security): the lookup and the fetch resolve separately, so a name that changes its
 * answer between the two (DNS rebinding) is not pinned here. On Workers, outbound fetch leaves through Cloudflare's
 * public network and can't reach private addresses; in local Node it can, which is why the lookup check exists.
 *
 * Workers only takes redirect "follow" or "manual", so every call here uses "manual" (a 3xx is then not ok).
 *
 * Only visible words come back (title, description, headings, body text, capped). Page text is untrusted content:
 * callers clean it and fence it as data before any AI model sees it.
 */

/** The fetch this reader uses (swapped in tests). */
export type Http = (url: string, init: RequestInit) => Promise<Response>;
/** Looks a host name up: every address it answers with, or [] when the name doesn't exist. Throws when the lookup fails. */
export type Resolver = (host: string) => Promise<string[]>;

/** The URL or the page can't be read safely. The message is safe to show to the business. */
export class PageRefused extends Error {}

/** One page's words. */
export type Page = { url: string; title: string; description: string; headings: string[]; text: string; links: string[] };

/** Largest page read, in bytes, so a huge page can't exhaust memory. */
export const MAX_BYTES = 1_500_000;
/** Most redirects followed. Each hop is checked again for private addresses (SSRF). */
export const MAX_REDIRECTS = 3;
/** Time allowed for each step of a fetch, in milliseconds. */
export const STEP_MS = 8000;
/** Most characters of page text kept, enough for a brief without sending a whole site to the model. */
export const MAX_TEXT = 6000;
const USER_AGENT = "Mozilla/5.0 (compatible; research-brief-reader/1.0)";
const INTERNAL_SUFFIX = /(?:^|\.)(?:localhost|local|internal|intranet|lan|home|corp|private|test|invalid|example|onion|arpa)$/i;
const HOST_CHARS = /^[a-z0-9.-]+$/;

/** What the person typed: a website address (made https) or a business name. */
export type Target = { kind: "url"; url: string } | { kind: "name"; name: string };

/**
 * Reads the person's one box. Something that looks like a web address (no spaces, a dot, optionally a scheme) becomes an
 * https:// URL; anything else is a business name. Other schemes (ftp:, file:, javascript:...) are refused.
 */
export function readTarget(input: string): Target {
  const s = String(input ?? "").normalize("NFKC").trim();
  if (s.length < 2) throw new PageRefused("Type your website address or your business name.");
  if (s.length > 300) throw new PageRefused("That’s too long. Type your website address or business name.");
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(s)?.[1]?.toLowerCase();
  if (scheme && scheme !== "http" && scheme !== "https" && s.includes("//")) throw new PageRefused("Use your website's https:// address.");
  if (scheme === "http" || scheme === "https") return { kind: "url", url: "https://" + s.replace(/^https?:\/\//i, "") };
  if (!/\s/.test(s) && /^[^/?#]+\.[a-z]{2,}(?:[/?#].*)?$/i.test(s)) return { kind: "url", url: "https://" + s };
  if (s.length > 120) throw new PageRefused("Business names can be up to 120 characters.");
  return { kind: "name", name: s };
}

/** The host of a URL we may fetch, or PageRefused. `ownHosts` are our app's own host names (never fetched). */
export function checkUrl(raw: string, ownHosts: string[] = []): URL {
  let u: URL;
  try { u = new URL(raw); } catch { throw new PageRefused("That address can't be read."); }
  if (u.protocol !== "https:") throw new PageRefused("Use your website's https:// address.");
  if (u.username || u.password) throw new PageRefused("That address can't be read.");
  if (u.port && u.port !== "443") throw new PageRefused("That address can't be read.");
  const host = u.hostname.replace(/\.$/, "").toLowerCase();
  // The URL parser turns every IPv4 spelling (decimal, hex, octal, short forms) into dotted form, and IPv6 into [..].
  if (host.startsWith("[") || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) throw new PageRefused("Use your website's name, not a numeric address.");
  if (!host.includes(".") || host.length > 253 || !HOST_CHARS.test(host) || host.split(".").some((l) => !l || l.length > 63)) throw new PageRefused("That address can't be read.");
  if (INTERNAL_SUFFIX.test(host)) throw new PageRefused("That address can't be read.");
  if (ownHosts.some((h) => host === h || host.endsWith("." + h))) throw new PageRefused("That address can't be read.");
  u.hash = "";
  return u;
}

const v4 = (a: string): number[] | null => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(a);
  if (!m) return null;
  const n = m.slice(1).map(Number);
  return n.every((x) => x <= 255) ? n : null;
};
/** IPv4 ranges that are not the public internet (RFC 6890 and friends), as [first octets, prefix length]. */
const V4_BLOCKED: [number[], number][] = [
  [[0], 8], [[10], 8], [[100, 64], 10], [[127], 8], [[169, 254], 16], [[172, 16], 12], [[192, 0, 0], 24], [[192, 0, 2], 24],
  [[192, 88, 99], 24], [[192, 168], 16], [[198, 18], 15], [[198, 51, 100], 24], [[203, 0, 113], 24], [[224], 4], [[240], 4],
];
const inV4 = (ip: number[], [net, bits]: [number[], number]) => {
  const n = (x: number[]) => ((x[0] ?? 0) << 24 >>> 0) + ((x[1] ?? 0) << 16) + ((x[2] ?? 0) << 8) + (x[3] ?? 0);
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return ((n(ip) & mask) >>> 0) === ((n(net) & mask) >>> 0);
};
const v6 = (a: string): number[] | null => {
  let s = a.toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
  const tail = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (tail) { const q = v4(tail[1]); if (!q) return null; s = s.slice(0, -tail[1].length) + ((q[0] << 8) | q[1]).toString(16) + ":" + ((q[2] << 8) | q[3]).toString(16); }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const part = (x: string) => (x ? x.split(":") : []);
  const head = part(halves[0]), rest = halves.length === 2 ? part(halves[1]) : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const groups = [...head, ...Array(fill).fill("0"), ...rest];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
};

/** Whether an address is on the public internet. Anything unparseable is not. */
export function isPublicAddress(a: string): boolean {
  const four = v4(a);
  if (four) return !V4_BLOCKED.some((r) => inV4(four, r)) && a !== "255.255.255.255";
  const six = v6(a);
  if (!six) return false;
  // Only global unicast (2000::/3), minus documentation (2001:db8::/32), IETF special use incl. Teredo (2001::/23)
  // and 6to4 (2002::/16), which can wrap a private IPv4 address. Mapped/compatible IPv4, ULA, link-local: refused.
  if ((six[0] & 0xe000) !== 0x2000) return false;
  if (six[0] === 0x2001 && six[1] === 0x0db8) return false;
  if (six[0] === 0x2001 && six[1] < 0x0200) return false;
  if (six[0] === 0x2002) return false;
  return true;
}

/** Looks a name up over DNS-over-HTTPS (A and AAAA). Throws when the lookup service can't be reached. */
export function dohResolver(http: Http, endpoint = "https://cloudflare-dns.com/dns-query"): Resolver {
  return async (host) => {
    const out: string[] = [];
    for (const type of ["A", "AAAA"]) {
      const res = await http(`${endpoint}?name=${encodeURIComponent(host)}&type=${type}`, { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(STEP_MS), redirect: "manual" });
      if (!res.ok) throw new Error(`DNS lookup answered ${res.status}`);
      const j = (await res.json()) as { Status?: number; Answer?: { type?: number; data?: unknown }[] };
      if (j.Status === 3) return [];
      if (j.Status !== 0) throw new Error(`DNS lookup status ${j.Status}`);
      for (const a of j.Answer ?? []) if ((a.type === 1 || a.type === 28) && typeof a.data === "string") out.push(a.data);
    }
    return [...new Set(out)];
  };
}

async function mustBePublic(host: string, resolve: Resolver) {
  let addrs: string[];
  try { addrs = await resolve(host); } catch { throw new PageRefused("We couldn’t look that website up just now. Try again in a minute."); }
  if (!addrs.length) throw new PageRefused("We couldn't find that website.");
  if (!addrs.every(isPublicAddress)) throw new PageRefused("That address can't be read.");
}

async function readCapped(res: Response): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) { chunks.push(value.subarray(0, value.byteLength - (size - MAX_BYTES))); await reader.cancel().catch(() => undefined); break; }
    chunks.push(value);
  }
  const all = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
  let at = 0;
  for (const c of chunks) { all.set(c, at); at += c.byteLength; }
  return new TextDecoder("utf-8", { fatal: false }).decode(all);
}

/** Fetches one page safely: every hop checked, at most 3 redirects, HTML or text only, capped. */
export async function fetchPage(raw: string, deps: { http: Http; resolve: Resolver; ownHosts?: string[] }): Promise<Page> {
  let url = checkUrl(raw, deps.ownHosts);
  for (let hop = 0; ; hop++) {
    await mustBePublic(url.hostname, deps.resolve);
    let res: Response;
    try {
      // No credentials option: Workers rejects it, and neither Workers nor Node keeps cookies for fetch.
      res = await deps.http(url.toString(), { method: "GET", redirect: "manual", signal: AbortSignal.timeout(STEP_MS),
        headers: { "user-agent": USER_AGENT, accept: "text/html,text/plain;q=0.8" } });
    } catch { throw new PageRefused("We couldn’t reach that website."); }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => undefined);
      const loc = res.headers.get("location");
      if (!loc || hop >= MAX_REDIRECTS) throw new PageRefused("That website sends us around in circles, so we couldn’t read it.");
      url = checkUrl(new URL(loc, url).toString(), deps.ownHosts);
      continue;
    }
    if (res.status !== 200) { await res.body?.cancel().catch(() => undefined); throw new PageRefused("That website didn’t let us read its page."); }
    const type = (res.headers.get("content-type") ?? "").toLowerCase();
    if (!/^(text\/html|application\/xhtml\+xml|text\/plain)\b/.test(type)) { await res.body?.cancel().catch(() => undefined); throw new PageRefused("That address isn’t a web page we can read."); }
    const body = await readCapped(res);
    return type.startsWith("text/plain") ? { url: url.toString(), title: "", description: "", headings: [], text: squash(body).slice(0, MAX_TEXT), links: [] } : pageWords(body, url);
  }
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", hellip: "…" };
const decode = (s: string) => s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (m, e: string) => {
  if (e[0] === "#") { const n = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : " "; }
  return ENTITIES[e.toLowerCase()] ?? m;
});
const squash = (s: string) => s.replace(/[ \t\r\f\v]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{2,}/g, "\n").trim();
const strip = (s: string) => squash(decode(s.replace(/<[^>]*>/g, " ")));
const attr = (tag: string, name: string) => new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag)?.slice(1).find((x) => x !== undefined) ?? "";

/** A page's visible words and its same-site links (pure; exported for tests). */
export function pageWords(html: string, base: URL): Page {
  const clean = html.replace(/<!--[\s\S]*?-->/g, " ").replace(/<(script|style|noscript|svg|template|iframe|object|canvas)\b[\s\S]*?<\/\1\s*>/gi, " ");
  const title = strip(/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(clean)?.[1] ?? "").slice(0, 200);
  let description = "";
  for (const m of clean.matchAll(/<meta\b[^>]*>/gi)) {
    const n = (attr(m[0], "name") || attr(m[0], "property")).toLowerCase();
    if (n === "description" || n === "og:description") { description = strip(attr(m[0], "content")).slice(0, 400); if (description) break; }
  }
  const headings = [...clean.matchAll(/<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]\s*>/gi)].map((m) => strip(m[1]).slice(0, 200)).filter(Boolean).slice(0, 20);
  const body = /<body\b[^>]*>([\s\S]*)/i.exec(clean)?.[1] ?? clean.replace(/<head\b[\s\S]*?<\/head\s*>/i, " ");
  const text = squash(decode(body.replace(/<(?:br|\/p|\/li|\/h\d|\/div|\/section|\/article|\/td|\/tr)\b[^>]*>/gi, "\n").replace(/<[^>]*>/g, " "))).slice(0, MAX_TEXT);
  const links: string[] = [];
  for (const m of clean.matchAll(/<a\b[^>]*>/gi)) {
    const href = decode(attr(m[0], "href")).trim();
    if (!href || /^(?:mailto|tel|javascript|data):/i.test(href)) continue;
    try { const u = new URL(href, base); if (u.protocol === "https:" && u.hostname === base.hostname) { u.hash = ""; links.push(u.toString()); } } catch { /* not a link */ }
    if (links.length >= 200) break;
  }
  return { url: base.toString(), title, description, headings, text, links: [...new Set(links)] };
}

const ABOUT = /\/(?:about|about-us|company|who-we-are|our-story|story|team|customers|clients|industries|who-we-serve|solutions|services|pricing|plans)(?:[/.?-]|$)/i;
/** Up to `n` of a home page's links that most likely say who the business is and whom it serves. */
export function aboutLinks(p: Page, n = 2): string[] {
  const home = new URL(p.url).pathname;
  return p.links.filter((l) => { try { const u = new URL(l); return u.pathname !== home && ABOUT.test(u.pathname); } catch { return false; } }).slice(0, n);
}

/** Sites that list businesses rather than being one: never taken as the business's own website. */
export const NOT_A_BUSINESS_SITE = /(?:^|\.)(?:linkedin|facebook|instagram|twitter|x|youtube|tiktok|wikipedia|crunchbase|yelp|glassdoor|indeed|bloomberg|zoominfo|dnb|yellowpages|bbb|trustpilot|g2|capterra|reddit|medium|pinterest|amazon|google|bing|apple|mapquest|tripadvisor|angi|houzz|craigslist|github)\.[a-z.]+$/i;
