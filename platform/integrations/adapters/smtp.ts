/**
 * A minimal SMTP submission client (RFC 5321, 3207 STARTTLS, 4954 AUTH). TLS is required: implicit on 465, STARTTLS on
 * 587, and a server on 587 that doesn't offer STARTTLS is refused rather than sent a password in the clear.
 * Replies map to our failure kinds: 535/534/530 = the sign-in was refused, other 5xx = the message or recipient was
 * refused (not retried), 421 or a 4.7.x code = throttled, other 4xx and dropped connections = try again later.
 */
import "server-only";
import { ProviderError } from "../errors";
import { LineConn, type Dialer } from "./mail-socket";

/** An SMTP submission server. Only 465 (TLS) and 587 (STARTTLS required), so a password never travels in the clear. */
export type SmtpServer = { host: string; port: 465 | 587 };
/** SMTP sign-in details (an app password, never the person's main password). */
export type SmtpAuth = { username: string; password: string };

type Reply = { code: number; lines: string[] };

async function reply(c: LineConn): Promise<Reply> {
  const lines: string[] = [];
  for (let i = 0; i < 100; i++) {
    const l = await c.readLine();
    const m = /^(\d{3})([ -])(.*)$/.exec(l);
    if (!m) throw new ProviderError("server", "The mail server sent something unreadable");
    lines.push(m[3]);
    if (m[2] === " ") return { code: Number(m[1]), lines };
  }
  throw new ProviderError("server", "The mail server sent too long an answer");
}

function expect(r: Reply, ok: number[], step: string): Reply {
  if (ok.includes(r.code)) return r;
  const msg = `SMTP ${r.code} at ${step}`;
  if ((step === "auth" && r.code >= 500) || r.code === 530 || r.code === 534 || r.code === 535) throw new ProviderError("auth", msg);
  if (r.code >= 500) throw new ProviderError("bad_request", msg);
  // "421 4.7.0 try again later" and friends: the server is throttling us.
  if (r.code === 421 || /^4\.7\.\d/.test(r.lines[0] ?? "")) throw new ProviderError("rate_limited", msg, 60_000);
  throw new ProviderError("server", msg);
}

async function cmd(c: LineConn, line: string, ok: number[], step: string): Promise<Reply> {
  await c.write(line + "\r\n");
  return expect(await reply(c), ok, step);
}

/** Opens, secures and authenticates a session; `work` runs inside it and the session is always closed. */
export async function smtpSession<T>(dial: Dialer, server: SmtpServer, auth: SmtpAuth, signal: AbortSignal, work: (c: LineConn) => Promise<T>): Promise<T> {
  const c = await LineConn.open(dial, server.host, server.port, server.port === 465 ? "on" : "starttls", signal, "mail");
  try {
    expect(await reply(c), [220], "greeting");
    let ehlo = await cmd(c, "EHLO proveandlaunch.app", [250], "ehlo");
    if (server.port === 587) {
      if (!ehlo.lines.some((l) => /^STARTTLS\b/i.test(l))) throw new ProviderError("bad_request", "The mail server doesn't offer encryption");
      await cmd(c, "STARTTLS", [220], "starttls");
      c.upgrade();
      ehlo = await cmd(c, "EHLO proveandlaunch.app", [250], "ehlo");
    }
    const mechs = ehlo.lines.find((l) => /^AUTH\b/i.test(l))?.toUpperCase().split(/\s+/).slice(1) ?? [];
    if (mechs.includes("PLAIN")) {
      await cmd(c, `AUTH PLAIN ${Buffer.from(`\0${auth.username}\0${auth.password}`, "utf8").toString("base64")}`, [235], "auth");
    } else if (mechs.includes("LOGIN")) {
      await cmd(c, "AUTH LOGIN", [334], "auth");
      await cmd(c, Buffer.from(auth.username, "utf8").toString("base64"), [334], "auth");
      await cmd(c, Buffer.from(auth.password, "utf8").toString("base64"), [235], "auth");
    } else throw new ProviderError("bad_request", "The mail server offers no sign-in we support");
    const out = await work(c);
    await c.write("QUIT\r\n").catch(() => {});
    return out;
  } finally {
    await c.close();
  }
}

/** Sends one message (already built, CRLF line endings) from `from` to `to`. Lines starting with "." are dot-stuffed. */
export async function smtpSend(c: LineConn, p: { from: string; to: string; message: string }): Promise<void> {
  await cmd(c, `MAIL FROM:<${p.from}>`, [250], "mail");
  await cmd(c, `RCPT TO:<${p.to}>`, [250, 251], "rcpt");
  await cmd(c, "DATA", [354], "data");
  const body = p.message.replace(/\r\n/g, "\n").split("\n").map((l) => (l.startsWith(".") ? "." + l : l)).join("\r\n");
  await c.write(body.replace(/(\r\n)?$/, "\r\n") + ".\r\n");
  expect(await reply(c), [250], "data");
}
