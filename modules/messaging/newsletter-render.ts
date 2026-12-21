/**
 * Turns what a business wrote for a newsletter into the email's HTML and plain text (BetaSMS spec phase 5b). Kept
 * apart from newsletters.ts because it is pure (no database, no secrets) and is also used for the preview.
 *
 * A business writes plain text with light formatting, never HTML: blank lines between paragraphs, "# " for a heading,
 * "- " for a list item, **bold**, and web links written out in full. Every character is escaped before it becomes
 * HTML, so a newsletter can't carry scripts, hidden content, forms or look-alike links; links are shown as their real
 * address. Every email ends with who sent it, their postal address (anti-spam law) and an unsubscribe link.
 */

/** The most links a newsletter may carry (each becomes a numbered, tracked link). */
export const NEWSLETTER_MAX_LINKS = 50;

const URL_RE = /https?:\/\/[^\s<>"'`]+/g;
const TRAILING = /[.,;:!?)\]]+$/;

/** A link written in a newsletter, if it is a plain web address (no user name or password, at most 2,000 characters). */
function cleanLink(raw: string): string | null {
  const s = raw.replace(TRAILING, "");
  if (s.length > 2000) return null;
  try {
    const u = new URL(s);
    if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password) return null;
    return s;
  } catch { return null; }
}

/** The web links in a newsletter's text, in order, each once. Stored with the newsletter so clicks can only go to them. */
export function newsletterLinks(body: string): string[] {
  const out: string[] = [];
  for (const m of body.match(URL_RE) ?? []) {
    const l = cleanLink(m);
    if (l && !out.includes(l)) out.push(l);
  }
  return out;
}

/** Escapes text for HTML, attribute-safe. */
export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** One line's inline formatting: escaped text, **bold**, and links (sent through `href(n)` when given). */
function inline(line: string, links: string[], href: (n: number) => string): string {
  let out = "", at = 0;
  for (const m of line.matchAll(URL_RE)) {
    const l = cleanLink(m[0]);
    if (!l) continue;
    out += bold(esc(line.slice(at, m.index)));
    const n = links.indexOf(l);
    out += `<a href="${esc(n >= 0 ? href(n) : l)}" style="color:#111;text-decoration:underline">${esc(l)}</a>`;
    at = m.index! + l.length;
  }
  return out + bold(esc(line.slice(at)));
}
const bold = (escaped: string) => escaped.replace(/\*\*([^*]{1,200})\*\*/g, "<strong>$1</strong>");

/** What the email is built from. URLs are made by the caller (they carry the recipient's token). */
export type NewsletterParts = {
  subject: string; preheader: string | null; body: string; fromName: string; postalAddress: string; links: string[];
  /** The tracked address of link n, or the link itself for a preview. */
  clickUrl: (n: number) => string;
  /** The 1x1 image that counts an open, or null for a preview. */
  openUrl: string | null;
  unsubscribeUrl: string;
};

/** The email's HTML and plain text. */
export function renderNewsletter(p: NewsletterParts): { html: string; text: string } {
  const blocks = p.body.replace(/\r\n?/g, "\n").trim().split(/\n{2,}/);
  const html: string[] = [];
  for (const b of blocks) {
    const lines = b.split("\n");
    if (lines.length === 1 && lines[0].startsWith("# ")) html.push(`<h2 style="font:700 22px/1.25 Arial,sans-serif;margin:24px 0 8px">${inline(lines[0].slice(2), p.links, p.clickUrl)}</h2>`);
    else if (lines.every((l) => l.startsWith("- "))) html.push(`<ul style="margin:0 0 16px;padding-left:20px">${lines.map((l) => `<li>${inline(l.slice(2), p.links, p.clickUrl)}</li>`).join("")}</ul>`);
    else html.push(`<p style="margin:0 0 16px">${lines.map((l) => inline(l, p.links, p.clickUrl)).join("<br>")}</p>`);
  }
  const footer = `You are getting this because you agreed to hear from ${esc(p.fromName)}.<br>${esc(p.postalAddress)}<br><a href="${esc(p.unsubscribeUrl)}" style="color:#555">Unsubscribe</a>`;
  const doc = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(p.subject)}</title></head>`
    + `<body style="margin:0;background:#f4f4ef;color:#111">`
    + (p.preheader ? `<div style="display:none;max-height:0;overflow:hidden">${esc(p.preheader)}</div>` : "")
    + `<div style="max-width:600px;margin:0 auto;padding:32px 24px;background:#ffffff;font:16px/1.55 Arial,sans-serif">${html.join("")}`
    + `<hr style="border:0;border-top:1px solid #ddd;margin:32px 0 16px"><p style="font-size:12px;color:#555;margin:0">${footer}</p></div>`
    + (p.openUrl ? `<img src="${esc(p.openUrl)}" width="1" height="1" alt="" style="display:block;border:0">` : "")
    + `</body></html>`;
  const text = `${p.body.replace(/\*\*([^*]{1,200})\*\*/g, "$1").trim()}\n\n--\nYou are getting this because you agreed to hear from ${p.fromName}.\n${p.postalAddress}\nUnsubscribe: ${p.unsubscribeUrl}\n`;
  return { html: doc, text };
}
