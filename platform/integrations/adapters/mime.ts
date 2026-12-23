/**
 * Plain-text email in RFC 5322 / MIME form, shared by the Gmail and SMTP adapters, plus the few parsing helpers the
 * IMAP adapter needs to match replies. Everything that goes into a header is checked here: a CR or LF can never reach
 * a header (no header injection), addresses must look like addresses, and non-ASCII text is RFC 2047 encoded.
 */
import { randomBytes } from "node:crypto";
import type { OutgoingEmail } from "../ports";

const CRLF = "\r\n";
const EMAIL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const MSGID = /^<[A-Za-z0-9._%+=$#!&*/?^`{|}~-]{1,200}@[A-Za-z0-9.-]{1,200}>$/;

/** A plain address we are willing to put in a header (no display-name tricks, no spaces, no line breaks). */
export function isAddress(s: unknown): s is string {
  return typeof s === "string" && s.length <= 254 && EMAIL.test(s);
}
/** True for a well-formed Message-ID, so replies can be threaded without letting odd text into a mail header. */
export const isMessageId = (s: unknown): s is string => typeof s === "string" && MSGID.test(s);

/** A fresh Message-ID on the sender's own domain, so replies thread and nothing points at us. */
export function newMessageId(from: string): string {
  const domain = isAddress(from) ? from.slice(from.lastIndexOf("@") + 1).toLowerCase() : "proveandlaunch.invalid";
  return `<${randomBytes(18).toString("base64url")}@${domain}>`;
}

const oneLine = (s: string) => s.replace(/[\r\n\t\u0000-\u001f\u007f]+/g, " ").trim();
const ascii = (s: string) => /^[\x20-\x7e]*$/.test(s);

/** RFC 2047 encoded-word (UTF-8, base64), split so no line runs past 76 characters. */
export function encodeWord(s: string): string {
  const v = oneLine(s);
  if (ascii(v)) return v;
  const out: string[] = [];
  let chunk = "";
  for (const ch of v) {
    if (Buffer.byteLength(chunk + ch, "utf8") > 45) { out.push(chunk); chunk = ""; }
    chunk += ch;
  }
  if (chunk) out.push(chunk);
  return out.map((c) => `=?UTF-8?B?${Buffer.from(c, "utf8").toString("base64")}?=`).join(`${CRLF} `);
}

/** "Display Name" <address>, with the name quoted (or encoded) so commas and quotes in it can't add recipients. */
export function mailbox(name: string, address: string): string {
  if (!isAddress(address)) throw new Error("Not an email address");
  const n = oneLine(name).slice(0, 100);
  if (!n) return address;
  return ascii(n) ? `"${n.replace(/["\\]/g, "\\$&")}" <${address}>` : `${encodeWord(n)} <${address}>`;
}

const base64Lines = (s: string) => (Buffer.from(s, "utf8").toString("base64").match(/.{1,76}/g) ?? []).join(CRLF);

/** The whole message, ready for SMTP DATA or Gmail's raw field. Lines end in CRLF; the body is base64 so no line is too long. */
export function buildMessage(m: OutgoingEmail, date = new Date()): string {
  if (!isAddress(m.from) || !isAddress(m.to)) throw new Error("Not an email address");
  if (!isMessageId(m.messageId)) throw new Error("Bad Message-ID");
  const h: string[] = [
    `From: ${mailbox(m.fromName, m.from)}`,
    `To: ${m.to}`,
    `Subject: ${encodeWord(m.subject.slice(0, 250))}`,
    `Date: ${date.toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: ${m.messageId}`,
  ];
  if (m.reply) {
    const refs = [...m.reply.references, m.reply.inReplyTo].filter(isMessageId).slice(-20);
    if (isMessageId(m.reply.inReplyTo)) h.push(`In-Reply-To: ${m.reply.inReplyTo}`);
    if (refs.length) h.push(`References: ${refs.join(`${CRLF} `)}`);
  }
  const unsub = (m.listUnsubscribe ?? []).filter((u) => /^(https:\/\/|mailto:)[^\s<>,]{1,500}$/.test(u)).slice(0, 2);
  if (unsub.length) {
    h.push(`List-Unsubscribe: ${unsub.map((u) => `<${u}>`).join(", ")}`);
    if (unsub.some((u) => u.startsWith("https://"))) h.push("List-Unsubscribe-Post: List-Unsubscribe=One-Click");
  }
  h.push("MIME-Version: 1.0", "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: base64");
  return h.join(CRLF) + CRLF + CRLF + base64Lines(m.text.replace(/\r?\n/g, CRLF)) + CRLF;
}

// ---------- Reading replies (IMAP) ----------

/** Header block → lower-cased name → unfolded value (first occurrence wins). */
export function parseHeaders(raw: string): Map<string, string> {
  const out = new Map<string, string>();
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  let name = "", value = "";
  const flush = () => { if (name && !out.has(name)) out.set(name, value.trim()); name = ""; value = ""; };
  for (const line of lines) {
    if (/^[ \t]/.test(line) && name) { value += " " + line.trim(); continue; }
    flush();
    const i = line.indexOf(":");
    if (i > 0) { name = line.slice(0, i).trim().toLowerCase(); value = line.slice(i + 1); }
  }
  flush();
  return out;
}

/** Every <message-id> in a header value (In-Reply-To, References), at most 50. */
export const messageIds = (v: string | undefined | null): string[] => (v?.match(/<[^<>\s]{1,300}>/g) ?? []).filter(isMessageId).slice(0, 50);

/** The bare address in a From header ("Name <a@b.c>" or "a@b.c"), lower-cased, or null. */
export function fromAddress(v: string | undefined | null): string | null {
  if (!v) return null;
  const m = v.match(/<([^<>\s]+)>/);
  const a = (m ? m[1] : v).trim().toLowerCase();
  return isAddress(a) ? a : null;
}

function decodeQP(s: string): string {
  const bytes: number[] = [];
  const t = s.replace(/=\r?\n/g, "");
  for (let i = 0; i < t.length; i++) {
    if (t[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(t.slice(i + 1, i + 3))) { bytes.push(parseInt(t.slice(i + 1, i + 3), 16)); i += 2; }
    else bytes.push(...Buffer.from(t[i], "utf8"));
  }
  return Buffer.from(bytes).toString("utf8");
}
function decodeBody(body: string, cte: string): string {
  const e = cte.toLowerCase();
  if (e.includes("base64")) { try { return Buffer.from(body.replace(/[^A-Za-z0-9+/=]/g, ""), "base64").toString("utf8"); } catch { return ""; } }
  if (e.includes("quoted-printable")) return decodeQP(body);
  return body;
}

/** Cleaned, short plain text: tags, control characters and quoted history removed. Untrusted input in, safe text out. */
export function cleanSnippet(text: string, max = 500): string {
  const kept: string[] = [];
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    if (/^\s*>/.test(line)) continue;
    // "On Mon, 7 Dec 2026, Dana wrote:" and similar start the quoted history.
    if (/^\s*(On .{1,200} wrote:|-{2,}\s*Original Message|From: .+@)/i.test(line)) break;
    kept.push(line);
  }
  return kept.join(" ").replace(/<[^>]*>/g, " ").replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&#39;|&apos;/gi, "'").replace(/&quot;/gi, '"')
    .replace(/[\u0000-\u001f\u007f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

/**
 * The plain-text part of a (possibly multipart, possibly truncated) message body, given its top-level headers. Best
 * effort: it's only used to spot a clear "stop".
 */
export function plainText(headers: Map<string, string>, body: string): string {
  const type = headers.get("content-type") ?? "text/plain";
  const boundary = type.match(/boundary="?([^";]{1,200})"?/i)?.[1];
  if (/^multipart\//i.test(type) && boundary) {
    for (const part of body.split(`--${boundary}`).slice(1)) {
      const i = part.search(/\r?\n\r?\n/);
      if (i < 0) continue;
      const ph = parseHeaders(part.slice(0, i));
      const inner = part.slice(i).replace(/^\r?\n\r?\n/, "");
      const pt = ph.get("content-type") ?? "text/plain";
      if (/^multipart\//i.test(pt)) { const t = plainText(ph, inner); if (t) return t; continue; }
      if (/^text\/plain/i.test(pt)) return decodeBody(inner, ph.get("content-transfer-encoding") ?? "");
    }
    return "";
  }
  const text = decodeBody(body, headers.get("content-transfer-encoding") ?? "");
  return /^text\/html/i.test(type) ? text.replace(/<br\s*\/?>|<\/p>/gi, "\n") : text;
}

/** Whether a clear stop request is about the phone ("stop calling me", "don't text us"), so the number is stopped too, not only the email. */
export const stopsCalls = (snippet: string): boolean => /\b(call|calling|text|texting|phone|phoning)\b/i.test(snippet);

/**
 * A short reply that clearly asks us to stop ("stop", "unsubscribe", "remove me", "please don't email me again").
 * Anything less clear is left for a person: we never opt someone out on a guess, and never ignore a clear ask.
 */
export function isClearOptOut(snippet: string): boolean {
  const s = snippet.toLowerCase().replace(/[’‘]/g, "'").replace(/[^a-z' ]+/g, " ").replace(/\s+/g, " ").trim();
  if (!s || s.length > 160) return false;
  return /^(please )?(stop|unsubscribe|opt out|remove me|take me off|remove)( (me|this|from|it|now|please|your list|the list|list|mailing list|emails?))*( please)?$/.test(s)
    || /^(please )?(do not|don't|dont) (contact|email|e mail|message|call|text|phone) (me|us)( again| anymore| any more)?( please)?$/.test(s)
    || /^(not interested )?(please )?stop (emailing|contacting|sending|calling|texting|messaging|phoning)( me| us)?( please)?$/.test(s)
    || /^not interested (please )?(unsubscribe|remove me|take me off)( (me|from|your list|the list|please))*$/.test(s);
}
