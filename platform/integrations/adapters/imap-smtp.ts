/**
 * Any mailbox that offers IMAP and SMTP, signed in with an app password: Yahoo, iCloud, Zoho, AOL, Fastmail, GMX, or
 * another provider whose server names the person types in. One adapter, because the protocol is the same; the presets
 * below only fill in each provider's published server names and ports.
 *
 * The "token" the call path hands this adapter is the person's saved sign-in (JSON, encrypted at rest with
 * CONNECTIONS_ENCRYPTION_KEY like every other connection token and never returned to a page). Servers are checked
 * again on every use (assertSafeServer), so a tampered row can't point a connection at an internal address.
 *  - send        → SMTP submission (465 implicit TLS or 587 STARTTLS), AUTH PLAIN/LOGIN
 *  - listReplies → IMAP 993: EXAMINE INBOX (read-only), UID SEARCH SINCE, headers + first 2 KB, matched on In-Reply-To/References
 *  - verify      → SMTP sign-in and IMAP sign-in, nothing sent
 */
import "server-only";
import { z } from "zod";
import { ProviderError } from "../errors";
import type { IncomingReply, MailboxProvider } from "../ports";
import { fetchSince, imapSession } from "./imap";
import { defaultDialer, type Dialer } from "./mail-socket";
import { buildMessage, cleanSnippet, fromAddress, isAddress, messageIds, parseHeaders, plainText } from "./mime";
import { smtpSend, smtpSession } from "./smtp";

/** Adapter key for any IMAP/SMTP mailbox. */
export const IMAP_SMTP_KEY = "ImapSmtp";

/** A known email provider's IMAP and SMTP servers, so a person only types their address and app password. */
export type Preset = { key: string; label: string; imap: string; smtp: string; smtpPort: 465 | 587; help: string };
/** Published server settings, checked 2026-12-05. Every one needs an app password (the normal password is refused). */
export const PRESETS: readonly Preset[] = [
  { key: "yahoo", label: "Yahoo Mail", imap: "imap.mail.yahoo.com", smtp: "smtp.mail.yahoo.com", smtpPort: 465, help: "Yahoo account security → Generate app password." },
  { key: "icloud", label: "iCloud Mail", imap: "imap.mail.me.com", smtp: "smtp.mail.me.com", smtpPort: 587, help: "appleid.apple.com → Sign-in and security → App-specific passwords." },
  { key: "zoho", label: "Zoho Mail", imap: "imap.zoho.com", smtp: "smtp.zoho.com", smtpPort: 465, help: "Zoho: turn on IMAP in Mail settings, then My account → Security → App passwords." },
  { key: "zoho-eu", label: "Zoho Mail (EU)", imap: "imap.zoho.eu", smtp: "smtp.zoho.eu", smtpPort: 465, help: "Zoho: turn on IMAP in Mail settings, then My account → Security → App passwords." },
  { key: "zoho-in", label: "Zoho Mail (India)", imap: "imap.zoho.in", smtp: "smtp.zoho.in", smtpPort: 465, help: "Zoho: turn on IMAP in Mail settings, then My account → Security → App passwords." },
  { key: "aol", label: "AOL Mail", imap: "imap.aol.com", smtp: "smtp.aol.com", smtpPort: 465, help: "AOL account security → Generate app password." },
  { key: "fastmail", label: "Fastmail", imap: "imap.fastmail.com", smtp: "smtp.fastmail.com", smtpPort: 465, help: "Fastmail Settings → Privacy & Security → App passwords (IMAP and SMTP access)." },
  { key: "gmx", label: "GMX Mail", imap: "imap.gmx.com", smtp: "mail.gmx.com", smtpPort: 465, help: "GMX settings → POP3 & IMAP: allow access, then use an app password if two-factor is on." },
];
/** A preset by key, or null. */
export const presetOf = (key: string) => PRESETS.find((p) => p.key === key) ?? null;

const BLOCKED_SUFFIX = /\.(local|localhost|internal|intranet|lan|home|corp|private|localdomain|test|invalid|example|onion|arpa)$/;
/**
 * A server name we are willing to connect to: a public-looking DNS name, never an IP address, never localhost or an
 * internal-only suffix. The runtime also refuses private and Cloudflare addresses, so a name that resolves inward fails there.
 */
export function isSafeHost(h: unknown): h is string {
  if (typeof h !== "string") return false;
  const v = h.trim().toLowerCase();
  if (v.length < 4 || v.length > 253 || v === "localhost" || BLOCKED_SUFFIX.test(v)) return false;
  if (/^[\d.]+$/.test(v) || v.includes(":") || v.includes("[")) return false;
  const labels = v.split(".");
  return labels.length >= 2 && /^[a-z]{2,63}$/.test(labels[labels.length - 1])
    && labels.every((l) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l));
}

/** The saved sign-in. Ports are limited to the TLS submission and IMAP ports. */
export const Credentials = z.object({
  v: z.literal(1),
  preset: z.string().max(40),
  address: z.string().refine(isAddress, "not an address").transform((s) => s.toLowerCase()),
  username: z.string().min(1).max(320).regex(/^[\x20-\x7e]+$/),
  password: z.string().min(1).max(200).regex(/^[\x20-\x7e]+$/),
  imap: z.object({ host: z.string().refine(isSafeHost, "not a public server name"), port: z.literal(993) }),
  smtp: z.object({ host: z.string().refine(isSafeHost, "not a public server name"), port: z.union([z.literal(465), z.literal(587)]) }),
});
/** Checked connection details for an IMAP/SMTP mailbox. */
export type Credentials = z.infer<typeof Credentials>;

function creds(token?: string): Credentials {
  if (!token) throw new ProviderError("auth", "No mailbox sign-in");
  let raw: unknown;
  try { raw = JSON.parse(token); } catch { throw new ProviderError("auth", "The saved mailbox sign-in is unreadable"); }
  const r = Credentials.safeParse(raw);
  if (!r.success) throw new ProviderError("auth", "The saved mailbox sign-in is unreadable");
  return r.data;
}

/** 7-day look-back cap for one IMAP search, whatever the caller asks. */
const MAX_LOOKBACK_MS = 7 * 86_400_000;

/**
 * The IMAP/SMTP mailbox adapter, for providers without a sign-in we support. Sends by SMTP and reads replies by
 * IMAP, over TLS only.
 */
export function imapSmtp(d: { dial?: Dialer } = {}): MailboxProvider {
  const dial = d.dial ?? defaultDialer;
  return {
    async send(m, o) {
      const c = creds(o.token);
      if (m.from.toLowerCase() !== c.address) throw new ProviderError("bad_request", "Sending from another address isn't allowed");
      await smtpSession(dial, c.smtp, c, o.signal, (s) => smtpSend(s, { from: c.address, to: m.to, message: buildMessage(m) }));
      return { providerMessageId: null, providerThreadId: null, messageId: m.messageId };
    },
    async listReplies(p, o) {
      const c = creds(o.token);
      const byId = new Map<string, string>();
      for (const t of p.threads) for (const id of t.messageIds) byId.set(id, t.key);
      if (!byId.size) return [];
      const since = new Date(Math.max(Date.parse(p.since), Date.now() - MAX_LOOKBACK_MS));
      const fetched = await imapSession(dial, c.imap, c, o.signal, (run) => fetchSince(run, since));
      const out: IncomingReply[] = [];
      for (const f of fetched) {
        const h = parseHeaders(f.headers);
        const from = fromAddress(h.get("from"));
        if (from === c.address) continue;
        const refs = [...messageIds(h.get("in-reply-to")), ...messageIds(h.get("references"))];
        const key = refs.map((r) => byId.get(r)).find(Boolean);
        if (!key) continue;
        const t = Date.parse(f.internalDate ?? h.get("date") ?? "");
        const at = Number.isFinite(t) ? new Date(t).toISOString() : new Date().toISOString();
        out.push({ key, providerMessageId: `uid:${f.uid}:${messageIds(h.get("message-id"))[0] ?? ""}`.slice(0, 400), messageId: messageIds(h.get("message-id"))[0] ?? null,
          from, at, snippet: cleanSnippet(plainText(h, f.body)) });
      }
      return out;
    },
    async verify(o) {
      const c = creds(o.token);
      await smtpSession(dial, c.smtp, c, o.signal, async () => undefined);
      await imapSession(dial, c.imap, c, o.signal, async () => undefined);
      return { address: c.address };
    },
  };
}
