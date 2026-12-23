import { describe, it, expect, afterEach } from "vitest";
import { buildMessage, cleanSnippet, encodeWord, isClearOptOut, mailbox, messageIds, newMessageId, parseHeaders, plainText, fromAddress, stopsCalls } from "@/platform/integrations/adapters/mime";
import { gmail, gmailScopes, GMAIL_READ, GMAIL_SEND } from "@/platform/integrations/adapters/gmail";
import { outlookMail, OUTLOOK_SCOPES } from "@/platform/integrations/adapters/outlook-mail";
import { imapSmtp, isSafeHost, PRESETS, type Credentials } from "@/platform/integrations/adapters/imap-smtp";
import { googleOAuth } from "@/platform/integrations/adapters/google-calendar";
import { microsoftOAuth } from "@/platform/integrations/adapters/microsoft-calendar";
import type { Dialer } from "@/platform/integrations/adapters/mail-socket";
import { smtpSend, smtpSession } from "@/platform/integrations/adapters/smtp";
import { imapScript, server, smtpOk } from "../../../tests/helpers/mail-server";
import type { Http } from "@/platform/integrations/adapters/apollo";
import { ProviderError } from "@/platform/integrations/errors";
import { Unsupported, type OutgoingEmail } from "@/platform/integrations/ports";

/** The mailbox adapters with the network replaced: recorded-shape HTTP answers for Gmail and Graph, scripted SMTP/IMAP servers. */

type Seen = { url: string; method: string; headers: Record<string, string>; body?: string };
function fake(answer: (s: Seen) => { status: number; json?: unknown }): Http & { seen: Seen[] } {
  const seen: Seen[] = [];
  const h = (async (url: string, init: Parameters<Http>[1]) => {
    const s = { url, method: init.method, headers: init.headers, body: init.body };
    seen.push(s);
    const a = answer(s);
    return { status: a.status, headers: { get: () => null }, text: async () => (a.json === undefined ? "" : JSON.stringify(a.json)) };
  }) as unknown as Http & { seen: Seen[] };
  h.seen = seen;
  return h;
}
const o = (token = "user-token") => ({ signal: new AbortController().signal, token });
const email = (over: Partial<OutgoingEmail> = {}): OutgoingEmail => ({ from: "dana@clinic.example.com", fromName: "Dana Reyes", to: "lee@acme.example.com", subject: "Quick question",
  text: "Hi Lee,\nAre you free Tuesday?\n.\n--\nClinic LLC · 1 Main St", messageId: "<abc123@clinic.example.com>", ...over });
const decodeBody = (raw: string) => Buffer.from(raw.split("\r\n\r\n")[1].replace(/\r\n/g, ""), "base64").toString("utf8");

describe("building emails (no header injection, correct encoding)", () => {
  it("writes a plain-text message with our Message-ID, CRLF lines and a base64 body", () => {
    const raw = buildMessage(email(), new Date("2026-12-07T15:00:00Z"));
    expect(raw).toContain('From: "Dana Reyes" <dana@clinic.example.com>\r\n');
    expect(raw).toContain("To: lee@acme.example.com\r\n");
    expect(raw).toContain("Message-ID: <abc123@clinic.example.com>\r\n");
    expect(raw).toContain("Content-Type: text/plain; charset=utf-8");
    expect(raw.split("\r\n").every((l) => l.length <= 998)).toBe(true);
    expect(decodeBody(raw)).toBe("Hi Lee,\r\nAre you free Tuesday?\r\n.\r\n--\r\nClinic LLC · 1 Main St");
  });
  it("never lets a line break in a name or subject become a new header", () => {
    const raw = buildMessage(email({ fromName: "Dana\r\nBcc: victim@evil.example", subject: "Hi\r\nBcc: victim@evil.example" }));
    expect(raw.split("\r\n\r\n")[0]).not.toMatch(/^Bcc:/m);
    expect(() => buildMessage(email({ to: "lee@acme.example.com\r\nBcc: x@evil.example" }))).toThrow();
    expect(() => buildMessage(email({ to: "a@b.com, c@d.com" }))).toThrow();
    expect(() => mailbox("x", "not an address")).toThrow();
  });
  it("quotes display names so a comma can't add a recipient, and encodes non-ASCII", () => {
    expect(mailbox('Reyes, Dana "DR"', "d@x.example.com")).toBe('"Reyes, Dana \\"DR\\"" <d@x.example.com>');
    expect(encodeWord("Café façade")).toMatch(/^=\?UTF-8\?B\?/);
    expect(Buffer.from(encodeWord("Café").slice(10, -2), "base64").toString()).toBe("Café");
  });
  it("threads replies with In-Reply-To and References", () => {
    const raw = buildMessage(email({ reply: { providerMessageId: null, providerThreadId: null, inReplyTo: "<two@x.example.com>", references: ["<one@x.example.com>"] } }));
    expect(raw).toContain("In-Reply-To: <two@x.example.com>");
    expect(raw).toMatch(/References: <one@x\.example\.com>\r\n <two@x\.example\.com>/);
  });
  it("makes Message-IDs on the sender's own domain", () => {
    expect(newMessageId("dana@clinic.example.com")).toMatch(/^<[A-Za-z0-9_-]{24}@clinic\.example\.com>$/);
  });
});

describe("reading replies (untrusted input)", () => {
  it("parses folded headers, ids and the From address", () => {
    const h = parseHeaders("Message-ID: <r1@acme.example.com>\r\nIn-Reply-To:\r\n <abc123@clinic.example.com>\r\nFrom: \"Lee\" <Lee@Acme.example.com>\r\n");
    expect(messageIds(h.get("in-reply-to"))).toEqual(["<abc123@clinic.example.com>"]);
    expect(fromAddress(h.get("from"))).toBe("lee@acme.example.com");
  });
  it("finds the plain-text part, drops quoted history and markup", () => {
    const body = "--b1\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n" + Buffer.from("Stop\r\n\r\nOn Mon, Dana wrote:\r\n> Hi Lee").toString("base64") + "\r\n--b1\r\nContent-Type: text/html\r\n\r\n<p>Stop</p>\r\n--b1--";
    const t = plainText(new Map([["content-type", 'multipart/alternative; boundary="b1"']]), body);
    expect(cleanSnippet(t)).toBe("Stop");
    expect(cleanSnippet("<script>alert(1)</script> thanks &amp; bye")).toBe("alert(1) thanks & bye");
  });
  it("opts out only on a clear ask, never on a guess", () => {
    for (const s of ["STOP", "Unsubscribe", "please remove me", "Remove me from your list please", "Don't email me again", "stop emailing me", "Take me off", "Stop calling me", "Please don’t call me again", "stop texting us", "Not interested, please remove me from your list"]) expect(isClearOptOut(s), s).toBe(true);
    for (const s of ["Stop calling me", "Don't text us again"]) expect(stopsCalls(s), s).toBe(true);
    for (const s of ["STOP", "Don't email me again"]) expect(stopsCalls(s), s).toBe(false);
    for (const s of ["", "Can't stop thinking about this, let's talk", "Not now, maybe in Q2", "Please remove the old pricing and resend", "Who are you?", "Don't call me on Tuesday", "Not interested", "x".repeat(200)]) expect(isClearOptOut(s), s).toBe(false);
  });
});

describe("Gmail adapter", () => {
  const deps = (http: Http) => ({ clientIdEnv: "TEST_MAIL_CLIENT_ID", client: async () => ({ clientId: "client-123", clientSecret: "shh" }), http, scopes: gmailScopes });
  afterEach(() => { delete process.env.GMAIL_READ_REPLIES; });
  it("asks only to send (a sensitive scope) unless reply reading is switched on after Google's assessment", () => {
    process.env.TEST_MAIL_CLIENT_ID = "client-123";
    const scopes = () => new URL(googleOAuth(deps(fake(() => ({ status: 200 })))).authorizeUrl({ state: "s", codeChallenge: "c", redirectUri: "https://app.example.com/cb" })).searchParams.get("scope")!.split(" ");
    expect(scopes()).toEqual(["openid", "email", GMAIL_SEND]);
    expect(scopes().join(" ")).not.toMatch(/readonly|modify|mail\.google\.com|metadata/);
    process.env.GMAIL_READ_REPLIES = "on";
    expect(scopes()).toContain(GMAIL_READ);
  });
  it("sends the built message as base64url raw, in the same thread when replying", async () => {
    const http = fake(() => ({ status: 200, json: { id: "m1", threadId: "t1", labelIds: ["SENT"] } }));
    const r = await gmail({ http }).send(email({ reply: { providerMessageId: "m0", providerThreadId: "t1", inReplyTo: "<a@b.example.com>", references: [] } }), o());
    expect(r).toEqual({ providerMessageId: "m1", providerThreadId: "t1", messageId: "<abc123@clinic.example.com>" });
    const s = http.seen[0];
    expect(s.url).toBe("https://gmail.googleapis.com/gmail/v1/users/me/messages/send");
    expect(s.headers.authorization).toBe("Bearer user-token");
    const body = JSON.parse(s.body!);
    expect(body.threadId).toBe("t1");
    expect(Buffer.from(body.raw, "base64url").toString()).toContain("In-Reply-To: <a@b.example.com>");
  });
  it("doesn't read replies while the restricted scope is off", async () => {
    const http = fake(() => ({ status: 200, json: {} }));
    await expect(gmail({ http }).listReplies({ since: new Date().toISOString(), threads: [{ key: "k", providerThreadId: "t1", messageIds: [] }] }, o())).rejects.toBeInstanceOf(Unsupported);
    expect(http.seen).toHaveLength(0);
  });
  it("with it on, reads only our threads and skips what we sent", async () => {
    process.env.GMAIL_READ_REPLIES = "on";
    const now = Date.now();
    const http = fake(() => ({ status: 200, json: { messages: [
      { id: "m1", labelIds: ["SENT"], internalDate: now - 1000, snippet: "ours", payload: { headers: [] } },
      { id: "m2", labelIds: ["INBOX"], internalDate: now, snippet: "Stop", payload: { headers: [{ name: "From", value: "Lee <lee@acme.example.com>" }, { name: "Message-ID", value: "<r@acme.example.com>" }] } },
      { id: "m3", labelIds: ["INBOX"], internalDate: now - 86_400_000 * 9, snippet: "old", payload: { headers: [] } },
    ] } }));
    const r = await gmail({ http }).listReplies({ since: new Date(now - 3600_000).toISOString(), threads: [{ key: "k1", providerThreadId: "t1", messageIds: [] }] }, o());
    expect(r).toEqual([{ key: "k1", providerMessageId: "m2", messageId: "<r@acme.example.com>", from: "lee@acme.example.com", at: new Date(now).toISOString(), snippet: "Stop" }]);
    expect(http.seen[0].url).toContain("/threads/t1?format=metadata");
  });
});

describe("Outlook adapter", () => {
  it("asks for Mail.Send and Mail.Read only, through the shared Microsoft sign-in", () => {
    process.env.TEST_MAIL_CLIENT_ID = "client-123";
    const u = new URL(microsoftOAuth({ clientIdEnv: "TEST_MAIL_CLIENT_ID", client: async () => ({ clientId: "c", clientSecret: "s" }), scopes: () => OUTLOOK_SCOPES }).authorizeUrl({ state: "s", codeChallenge: "c", redirectUri: "https://app.example.com/cb" }));
    expect(u.searchParams.get("scope")).toBe(OUTLOOK_SCOPES.join(" "));
    expect(u.searchParams.get("scope")).not.toMatch(/ReadWrite|Mail\.Read\.Shared|Calendars/);
  });
  it("creates a draft (to learn its ids) then sends it", async () => {
    const http = fake((s) => s.url.endsWith("/me/messages") ? { status: 201, json: { id: "AAMk1", conversationId: "CONV1", internetMessageId: "<graph1@outlook.example.com>" } } : { status: 202 });
    const r = await outlookMail({ http }).send(email(), o());
    expect(r).toEqual({ providerMessageId: "AAMk1", providerThreadId: "CONV1", messageId: "<graph1@outlook.example.com>" });
    expect(http.seen.map((s) => `${s.method} ${new URL(s.url).pathname}`)).toEqual(["POST /v1.0/me/messages", "POST /v1.0/me/messages/AAMk1/send"]);
    const body = JSON.parse(http.seen[0].body!);
    expect(body.body).toEqual({ contentType: "Text", content: email().text });
    expect(body.toRecipients).toEqual([{ emailAddress: { address: "lee@acme.example.com" } }]);
  });
  it("replies inside the conversation, to the prospect only", async () => {
    const http = fake((s) => s.url.includes("/createReply") ? { status: 201, json: { id: "D2", conversationId: "CONV1", internetMessageId: "<g2@o.example.com>" } } : { status: s.method === "PATCH" ? 200 : 202, json: s.method === "PATCH" ? {} : undefined });
    await outlookMail({ http }).send(email({ reply: { providerMessageId: "AAMk1", providerThreadId: "CONV1", inReplyTo: "<g1@o.example.com>", references: [] } }), o());
    expect(http.seen.map((s) => `${s.method} ${new URL(s.url).pathname}`)).toEqual(["POST /v1.0/me/messages/AAMk1/createReply", "PATCH /v1.0/me/messages/D2", "POST /v1.0/me/messages/D2/send"]);
    expect(JSON.parse(http.seen[1].body!)).toMatchObject({ toRecipients: [{ emailAddress: { address: "lee@acme.example.com" } }], ccRecipients: [], bccRecipients: [] });
  });
  it("returns replies in our conversations only", async () => {
    const now = new Date().toISOString();
    const http = fake(() => ({ status: 200, json: { value: [
      { id: "X1", conversationId: "CONV1", internetMessageId: "<r1@acme.example.com>", receivedDateTime: now, bodyPreview: "Sounds good", from: { emailAddress: { address: "Lee@Acme.example.com" } } },
      { id: "X2", conversationId: "OTHER", receivedDateTime: now, bodyPreview: "newsletter", from: { emailAddress: { address: "news@x.example.com" } } },
    ] } }));
    const r = await outlookMail({ http }).listReplies({ since: now, threads: [{ key: "k1", providerThreadId: "CONV1", messageIds: [] }] }, o());
    expect(r).toEqual([{ key: "k1", providerMessageId: "X1", messageId: "<r1@acme.example.com>", from: "lee@acme.example.com", at: now, snippet: "Sounds good" }]);
    expect(decodeURIComponent(http.seen[0].url)).toContain("mailFolders/inbox/messages?$filter=receivedDateTime ge ");
  });
  it("maps a refused sign-in to an auth failure", async () => {
    const http = fake(() => ({ status: 401, json: { error: { code: "InvalidAuthenticationToken" } } }));
    await expect(outlookMail({ http }).send(email(), o())).rejects.toMatchObject({ kind: "auth" });
  });
});

const CREDS: Credentials = { v: 1, preset: "yahoo", address: "dana@clinic.example.com", username: "dana@clinic.example.com", password: "abcd efgh ijkl mnop",
  imap: { host: "imap.mail.yahoo.com", port: 993 }, smtp: { host: "smtp.mail.yahoo.com", port: 465 } };
const token = (over: Partial<Credentials> = {}) => JSON.stringify({ ...CREDS, ...over });

describe("IMAP/SMTP adapter", () => {
  it("only connects to public server names", () => {
    for (const h of ["imap.mail.yahoo.com", "mail.example.com", "smtp.zoho.eu"]) expect(isSafeHost(h), h).toBe(true);
    for (const h of ["localhost", "127.0.0.1", "10.0.0.5", "[::1]", "mail.internal", "db.local", "metadata.google.internal", "169.254.169.254", "intranet", "a..b.com", "evil.com:25", "x.corp"]) expect(isSafeHost(h), h).toBe(false);
    for (const p of PRESETS) { expect(isSafeHost(p.imap)).toBe(true); expect(isSafeHost(p.smtp)).toBe(true); }
  });
  it("sends over implicit TLS with AUTH PLAIN", async () => {
    const dials: string[] = [];
    const s = server("220 smtp ready\r\n", smtpOk(), { onDial: (h, p, t) => dials.push(`${h}:${p}:${t}`) });
    await imapSmtp({ dial: s.dial }).send(email(), o(token()));
    expect(dials).toEqual(["smtp.mail.yahoo.com:465:on"]);
    expect(s.log).toContain(`TLS AUTH PLAIN ${Buffer.from("\0dana@clinic.example.com\0abcd efgh ijkl mnop").toString("base64")}`);
    expect(s.log).toContain("TLS MAIL FROM:<dana@clinic.example.com>");
    expect(s.log).toContain("TLS RCPT TO:<lee@acme.example.com>");
    const data = s.log.find((l) => l.startsWith("DATA:"))!;
    expect(data).toContain("Message-ID: <abc123@clinic.example.com>");
  });
  it("dot-stuffs body lines that start with a dot, so a lone '.' can't end the message early", async () => {
    const s = server("220 r\r\n", smtpOk());
    await smtpSession(s.dial, { host: "smtp.mail.yahoo.com", port: 465 }, { username: "u", password: "p" }, new AbortController().signal,
      (c) => smtpSend(c, { from: "dana@clinic.example.com", to: "lee@acme.example.com", message: "Subject: x\r\n\r\nline one\r\n.\r\n.hidden\r\n" }));
    expect(s.log.find((l) => l.startsWith("DATA:"))).toBe("DATA:Subject: x\n\nline one\n..\n..hidden\n");
  });
  it("upgrades with STARTTLS on 587 before signing in, and refuses a server that won't encrypt", async () => {
    const s = server("220 ready\r\n", smtpOk({ starttls: true, auth: "LOGIN" }));
    await imapSmtp({ dial: s.dial }).send(email(), o(token({ smtp: { host: "smtp.mail.me.com", port: 587 } })));
    const authAt = s.log.findIndex((l) => l.includes("AUTH"));
    expect(s.log.indexOf("STARTTLS")).toBeLessThan(authAt);
    expect(s.log[authAt].startsWith("TLS ")).toBe(true);
    const plain = server("220 ready\r\n", smtpOk({ starttls: false }));
    await expect(imapSmtp({ dial: plain.dial }).send(email(), o(token({ smtp: { host: "smtp.mail.me.com", port: 587 } })))).rejects.toMatchObject({ kind: "bad_request" });
    expect(plain.log.some((l) => l.includes("AUTH"))).toBe(false);
  });
  it("maps a refused password to auth and a refused recipient to bad_request", async () => {
    await expect(imapSmtp({ dial: server("220 r\r\n", smtpOk({ refuseAuth: true })).dial }).send(email(), o(token()))).rejects.toMatchObject({ kind: "auth" });
    await expect(imapSmtp({ dial: server("220 r\r\n", smtpOk({ refuseRcpt: true })).dial }).send(email(), o(token()))).rejects.toMatchObject({ kind: "bad_request" });
  });
  it("won't send as another address or use a tampered server from the saved sign-in", async () => {
    const s = server("220 r\r\n", smtpOk());
    await expect(imapSmtp({ dial: s.dial }).send(email({ from: "ceo@other.example.com" }), o(token()))).rejects.toBeInstanceOf(ProviderError);
    await expect(imapSmtp({ dial: s.dial }).send(email(), o(token({ smtp: { host: "127.0.0.1", port: 465 } })))).rejects.toMatchObject({ kind: "auth" });
    await expect(imapSmtp({ dial: s.dial }).send(email(), o(JSON.stringify({ ...CREDS, smtp: { host: "smtp.mail.yahoo.com", port: 25 } })))).rejects.toMatchObject({ kind: "auth" });
    expect(s.log).toHaveLength(0);
  });

  it("reads replies read-only (EXAMINE) and matches them to our threads by In-Reply-To/References", async () => {
    const msgs = [
      { uid: 41, headers: "Message-ID: <r1@acme.example.com>\r\nIn-Reply-To: <abc123@clinic.example.com>\r\nFrom: Lee <lee@acme.example.com>\r\n\r\n", body: "Please stop\r\n\r\nOn Mon, Dana wrote:\r\n> hi\r\n" },
      { uid: 42, headers: "Message-ID: <n1@news.example.com>\r\nFrom: news@news.example.com\r\n\r\n", body: "Weekly digest" },
      { uid: 43, headers: "Message-ID: <r2@acme.example.com>\r\nReferences: <zzz@clinic.example.com> <def456@clinic.example.com>\r\nFrom: kim@acme.example.com\r\n\r\n", body: "Loop me in {weird} braces" },
    ];
    const s = server("* OK IMAP ready\r\n", imapScript(msgs));
    const r = await imapSmtp({ dial: s.dial }).listReplies({ since: new Date(Date.now() - 3600_000).toISOString(),
      threads: [{ key: "k1", providerThreadId: null, messageIds: ["<abc123@clinic.example.com>"] }, { key: "k2", providerThreadId: null, messageIds: ["<def456@clinic.example.com>"] }] }, o(token()));
    expect(r.map((x) => [x.key, x.from, x.snippet])).toEqual([["k1", "lee@acme.example.com", "Please stop"], ["k2", "kim@acme.example.com", "Loop me in {weird} braces"]]);
    expect(s.log.some((l) => / SELECT /.test(l))).toBe(false);
    expect(s.log.some((l) => /BODY\.PEEK\[TEXT\]<0\.2048>/.test(l))).toBe(true);
    expect(s.log.find((l) => l.includes("LOGIN"))).toContain('"abcd efgh ijkl mnop"');
  });
  it("checks both servers when verifying, and maps a refused IMAP login to auth", async () => {
    const both = (imapOpts: { refuseLogin?: boolean } = {}): Dialer => async (h, p, t) => (p === 993 ? server("* OK\r\n", imapScript([], imapOpts)) : server("220 r\r\n", smtpOk())).dial(h, p, t);
    await expect(imapSmtp({ dial: both() }).verify(o(token()))).resolves.toEqual({ address: "dana@clinic.example.com" });
    await expect(imapSmtp({ dial: both({ refuseLogin: true }) }).verify(o(token()))).rejects.toMatchObject({ kind: "auth" });
  });
  it("gives up when the server stalls past the job's time limit", async () => {
    const ac = new AbortController();
    const silent: Dialer = async () => ({ readable: new ReadableStream(), writable: new WritableStream(), close: () => {} });
    const p = imapSmtp({ dial: silent }).send(email(), { signal: ac.signal, token: token() });
    setTimeout(() => ac.abort(), 20);
    await expect(p).rejects.toMatchObject({ kind: "timeout" });
  });
});
