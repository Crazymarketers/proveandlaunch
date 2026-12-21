/**
 * A minimal, read-only IMAP4rev1 client (RFC 3501) over implicit TLS (993). It signs in, opens the inbox with EXAMINE
 * (read-only, so nothing is marked as read or changed), finds messages received since a date and fetches only the
 * headers we match replies on plus the first 2 KB of the body. It never fetches attachments, other folders or more
 * than 200 messages a run.
 */
import "server-only";
import { ProviderError } from "../errors";
import { LineConn, type Dialer } from "./mail-socket";

/** An IMAP server address. Implicit TLS on 993 only, so a password never travels in the clear. */
export type ImapServer = { host: string; port: 993 };
/** IMAP sign-in details (an app password, never the person's main password). */
export type ImapAuth = { username: string; password: string };
/** One fetched message: its UID, the requested header lines and the start of its body, as the server sent them. */
export type Fetched = { uid: number; headers: string; body: string; internalDate: string | null };

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** IMAP date for SEARCH SINCE (day granularity, "7-Dec-2026"). */
export const imapDate = (d: Date) => `${d.getUTCDate()}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()}`;

/** An IMAP quoted string. Only printable ASCII is allowed (app passwords and addresses are), so nothing can break out of the quotes. */
export function quoted(s: string): string {
  if (!/^[\x20-\x7e]{1,320}$/.test(s)) throw new ProviderError("bad_request", "The user name or password has characters the mail server can't take");
  return `"${s.replace(/["\\]/g, "\\$&")}"`;
}

/** Reads one response line, pulling in any {n} literals it announces, as alternating text and literal parts. */
async function readResponse(c: LineConn): Promise<{ text: string; parts: { text: string; literal: string | null }[] }> {
  const parts: { text: string; literal: string | null }[] = [];
  let all = "";
  for (let i = 0; i < 50; i++) {
    const line = await c.readLine();
    const m = /\{(\d{1,7})\}$/.exec(line);
    if (!m) { parts.push({ text: line, literal: null }); all += line; return { text: all, parts }; }
    const lit = await c.readBytes(Number(m[1]));
    parts.push({ text: line, literal: lit });
    all += line;
  }
  throw new ProviderError("server", "The mail server sent too long an answer");
}

let tagN = 0;
/** Sends a tagged command; returns the untagged responses before its completion. NO/BAD → our failure kinds. */
async function command(c: LineConn, cmdText: string, step: string) {
  const tag = `p${(++tagN % 100000).toString().padStart(5, "0")}`;
  await c.write(`${tag} ${cmdText}\r\n`);
  const untagged: Awaited<ReturnType<typeof readResponse>>[] = [];
  for (let i = 0; i < 5000; i++) {
    const r = await readResponse(c);
    if (r.text.startsWith(`${tag} `)) {
      const status = r.text.slice(tag.length + 1).split(" ")[0].toUpperCase();
      if (status === "OK") return untagged;
      if (step === "login" || /\[(AUTHENTICATIONFAILED|AUTHORIZATIONFAILED|PRIVACYREQUIRED)\]/i.test(r.text)) throw new ProviderError("auth", `IMAP ${status} at ${step}`);
      throw new ProviderError(status === "BAD" ? "bad_request" : "server", `IMAP ${status} at ${step}`);
    }
    untagged.push(r);
  }
  throw new ProviderError("server", "The mail server sent too many answers");
}

/** Signs in and runs `work`; always logs out and closes. */
export async function imapSession<T>(dial: Dialer, server: ImapServer, auth: ImapAuth, signal: AbortSignal, work: (run: (cmd: string, step: string) => ReturnType<typeof command>) => Promise<T>): Promise<T> {
  const c = await LineConn.open(dial, server.host, server.port, "on", signal, "mail");
  try {
    const hello = await c.readLine();
    if (!/^\* (OK|PREAUTH)\b/i.test(hello)) throw new ProviderError("server", "The mail server refused the connection");
    await command(c, `LOGIN ${quoted(auth.username)} ${quoted(auth.password)}`, "login");
    const out = await work((cmd, step) => command(c, cmd, step));
    await c.write("p99999 LOGOUT\r\n").catch(() => {});
    return out;
  } finally {
    await c.close();
  }
}

/** Messages in the inbox received since `since`: at most the newest 200, headers we match on plus the body's first 2 KB. */
export async function fetchSince(run: (cmd: string, step: string) => ReturnType<typeof command>, since: Date): Promise<Fetched[]> {
  await run("EXAMINE INBOX", "examine");
  const found = await run(`UID SEARCH SINCE ${imapDate(since)}`, "search");
  const uids = found.flatMap((r) => (/^\* SEARCH\b/i.test(r.text) ? r.text.replace(/^\* SEARCH/i, "").trim().split(/\s+/).filter((x) => /^\d{1,10}$/.test(x)).map(Number) : []))
    .sort((a, b) => a - b).slice(-200);
  if (!uids.length) return [];
  const resp = await run(`UID FETCH ${uids.join(",")} (UID INTERNALDATE BODY.PEEK[HEADER.FIELDS (MESSAGE-ID IN-REPLY-TO REFERENCES FROM DATE CONTENT-TYPE CONTENT-TRANSFER-ENCODING)] BODY.PEEK[TEXT]<0.2048>)`, "fetch");
  const out: Fetched[] = [];
  for (const r of resp) {
    if (!/^\* \d+ FETCH\b/i.test(r.text)) continue;
    const uid = Number(/\bUID (\d{1,10})\b/i.exec(r.text)?.[1] ?? NaN);
    if (!Number.isFinite(uid)) continue;
    const internalDate = /INTERNALDATE "([^"]{1,40})"/i.exec(r.text)?.[1] ?? null;
    let headers = "", body = "";
    for (const p of r.parts) {
      if (p.literal === null) continue;
      if (/HEADER\.FIELDS[^{]*\{\d+\}$/i.test(p.text)) headers = p.literal;
      else if (/BODY\[TEXT\](<\d+>)?\s*\{\d+\}$/i.test(p.text)) body = p.literal;
    }
    out.push({ uid, headers, body, internalDate });
  }
  return out;
}
