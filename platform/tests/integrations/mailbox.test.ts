import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as I from "@/platform/integrations";
import * as S from "@/products/launch/sales";
import * as UC from "@/platform/integrations/user-connections";
import { setCatalogHttp } from "@/platform/integrations/catalog";
import { setMailDialer, type Dialer } from "@/platform/integrations/adapters/mail-socket";
import { demoMailboxReset } from "@/platform/integrations/adapters/mock-mailbox";
import { CONNECT_TRIES } from "@/platform/integrations/mailbox";
import type { Http } from "@/platform/integrations/adapters/apollo";
import { dispatchEvents } from "@/shared/events/consume";
import { hashSubject, isOptedOut, recordOptOut } from "@/platform/privacy";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../tests/helpers/fixtures";
import { imapScript, server, smtpOk } from "../../../tests/helpers/mail-server";

/**
 * Mailboxes end to end on the database, with the network replaced (scripted SMTP/IMAP servers, faked Gmail HTTP): people
 * connect their own mailbox, the sales module's rules decide who may be emailed, sends keep only ids and fingerprints,
 * replies come back onto the lead's timeline, a clear "stop" opts the person out everywhere, and nobody sees anyone
 * else's mailbox: not another business, not a teammate, not the owner (who only sees who is connected and counts).
 */
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const meta = { ip: "203.0.113.9", userAgent: "vitest" };
const ok = <T>(r: { ok: true; data: T } | { ok: false; error: string }): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const as = <T>(actor: Actor, fn: Parameters<typeof withTenant<T>>[1]) => withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as "owner" }, fn);
const FOOTER = "Acme Dental LLC · 1400 Main St, Dallas, TX 75202\nNot interested? Reply “stop”.";
const APP_PW = "abcd efgh ijkl mnop";

// ---------- Scripted mail servers: one SMTP and one IMAP per dial, sharing these logs and this inbox ----------
let smtpLogs: string[][] = [], imapLogs: string[][] = [], dials: string[] = [];
let inbox: { uid: number; headers: string; body: string }[] = [];
let refuse = { auth: false, imap: false };
const dialer: Dialer = async (host, port, tls) => {
  dials.push(`${host}:${port}`);
  if (port === 993) { const s = server("* OK ready\r\n", imapScript(inbox, { refuseLogin: refuse.imap || refuse.auth })); imapLogs.push(s.log); return s.dial(host, port, tls); }
  const s = server("220 ready\r\n", smtpOk({ refuseAuth: refuse.auth })); smtpLogs.push(s.log); return s.dial(host, port, tls);
};
const sentData = () => smtpLogs.flat().filter((l) => l.startsWith("DATA:")).map((l) => l.slice(5));
const bodyOf = (raw: string) => Buffer.from(raw.split("\n\n")[1].replace(/\n/g, ""), "base64").toString("utf8");

// ---------- Faked Gmail ----------
let gmailCalls: { url: string; body: string | undefined }[] = [];
const http: Http = async (url, init) => {
  gmailCalls.push({ url, body: init.body });
  const res = (status: number, b: unknown) => ({ status, headers: { get: () => null }, text: async () => JSON.stringify(b) });
  if (url.endsWith("/messages/send")) return res(200, { id: "g" + gmailCalls.length, threadId: "gt1" });
  return res(404, {});
};

let a: string, b: string;
let ownerA: Actor, repA: Actor, rep2A: Actor, mktA: Actor, repB: Actor;
async function makeLead(t: string, owner: string, email: string, verified = true) {
  return withPlatform(PLATFORM_ACTOR, async (q) => {
    const tag = randomUUID().slice(0, 8);
    const co = (await q.query<{ id: string }>("insert into sales.companies(tenant_id, ref, name, industry) values ($1,$2,'Acme','Software') returning id", [t, "co-" + tag])).rows[0].id;
    const ct = (await q.query<{ id: string }>("insert into sales.contacts(tenant_id, company_id, ref, name, title, email, verified) values ($1,$2,$3,'Lee Park','Ops lead',$4,$5) returning id",
      [t, co, "p-" + tag, email, verified])).rows[0].id;
    return (await q.query<{ id: string }>("insert into sales.leads(tenant_id, contact_id, company_id, owner_id) values ($1,$2,$3,$4) returning id", [t, ct, co, owner])).rows[0].id;
  });
}
const actor = async (t: string, role: "owner" | "sales" | "marketing_lead"): Promise<Actor> => ({ userId: await makeUser(t, role), tenantId: t, role });
const addr = (who: string) => `${who}.${randomUUID().slice(0, 6)}@acme-prospect.com`;
const outbox = (type: string, t: string) => db<{ payload: Record<string, unknown> }>("select payload from platform.events_outbox where type = $1 and tenant_id = $2 order by id", [type, t]);
const timeline = (lead: string) => db<{ notes: string; kind: string }>("select notes, kind from sales.activities where lead_id = $1 order by id", [lead]);
const connectYahoo = (who: Actor, password = APP_PW) => S.connectMailbox(who, meta, { preset: "yahoo", address: "dana@clinic-mail.com", password });

beforeAll(async () => {
  setMailDialer(dialer);
  setCatalogHttp(http);
  a = await makeTenant(); b = await makeTenant();
  ownerA = await actor(a, "owner"); repA = await actor(a, "sales"); rep2A = await actor(a, "sales"); mktA = await actor(a, "marketing_lead"); repB = await actor(b, "sales");
  ok(await S.saveSetup(ownerA, meta, { section: "email", data: { footer: FOOTER } }));
});
afterAll(() => { setMailDialer(null); setCatalogHttp(undefined); delete process.env.IMAP_SMTP_ADAPTER; delete process.env.GMAIL_ADAPTER; delete process.env.GOOGLE_CALENDAR_CLIENT_ID; });
beforeEach(() => { smtpLogs = []; imapLogs = []; dials = []; inbox = []; refuse = { auth: false, imap: false }; gmailCalls = []; demoMailboxReset(); });

describe("with no mailbox provider switched on (demo)", () => {
  it("sends to the demo mailbox, marked demo, and puts it on the timeline once", async () => {
    const lead = await makeLead(a, repA.userId, addr("demo"));
    expect(await as(repA, (q) => I.myMailbox.status(q))).toEqual({ state: "demo" });
    const r = await S.sendLeadEmail(repA, meta, { leadId: lead, subject: "Hello", body: "Hi Lee" });
    expect(r).toMatchObject({ ok: true, data: { demo: true } });
    expect(await outbox("email.sent", a)).toContainEqual({ payload: { leadId: lead, step: null, source: "mailbox" } });
    await dispatchEvents(200);
    const t = await timeline(lead);
    expect(t.filter((x) => x.kind === "email").map((x) => x.notes)).toEqual(["Emailed from your mailbox: “Hello” (demo, not sent)"]);
    expect(t.some((x) => /Sequence email/.test(x.notes))).toBe(false);
    expect((await db<{ stage: string }>("select stage from sales.leads where id = $1", [lead]))[0].stage).toBe("contacted");
  });
});

describe("the business's rules, checked on the server", () => {
  it("refuses opted-out, do-not-contact (address or domain), bounced and unverified addresses", async () => {
    const out = addr("optout");
    const l1 = await makeLead(a, repA.userId, out);
    await as(repA, (q) => recordOptOut(q, { email: out, note: "test" }));
    expect(await S.sendLeadEmail(repA, meta, { leadId: l1, subject: "Hi", body: "x" })).toMatchObject({ ok: false, error: "This person asked not to be contacted." });
    const domainLead = await makeLead(a, repA.userId, `someone@blocked-${randomUUID().slice(0, 6)}.com`);
    const domain = (await db<{ email: string }>("select ct.email from sales.leads l join sales.contacts ct on ct.id = l.contact_id where l.id = $1", [domainLead]))[0].email.split("@")[1];
    ok(await S.addSuppression(ownerA, meta, { value: domain, reason: "Competitor" }));
    expect(await S.sendLeadEmail(repA, meta, { leadId: domainLead, subject: "Hi", body: "x" })).toMatchObject({ ok: false, error: "This address is on your do-not-contact list." });
    const unverified = await makeLead(a, repA.userId, addr("unverified"), false);
    expect(await S.sendLeadEmail(repA, meta, { leadId: unverified, subject: "Hi", body: "x" })).toMatchObject({ ok: false, error: expect.stringMatching(/isn’t verified/) });
    ok(await S.saveSetup(ownerA, meta, { section: "review", data: { holdUnverified: false } }));
    expect(await S.sendLeadEmail(repA, meta, { leadId: unverified, subject: "Hi", body: "x" })).toMatchObject({ ok: true });
    ok(await S.saveSetup(ownerA, meta, { section: "review", data: { holdUnverified: true } }));
  });

  it("refuses to send until the owner adds a compliance footer, and always adds it", async () => {
    const t = await makeTenant();
    const owner = await actor(t, "owner"), rep = await actor(t, "sales");
    const lead = await makeLead(t, rep.userId, addr("nofooter"));
    expect(await S.sendLeadEmail(rep, meta, { leadId: lead, subject: "Hi", body: "x" })).toMatchObject({ ok: false, error: expect.stringMatching(/owner needs to add the compliance footer/) });
    ok(await S.saveSetup(owner, meta, { section: "email", data: { footer: "Shop Inc · 2 Elm St, Austin TX\nReply stop to opt out." } }));
    expect(await S.sendLeadEmail(rep, meta, { leadId: lead, subject: "Hi", body: "x" })).toMatchObject({ ok: true });
    expect(S.withFooter("Hi Lee\n\n", "Shop Inc")).toBe("Hi Lee\n\n--\nShop Inc");
  });

  it("stops at the owner's daily limit for each mailbox", async () => {
    const t = await makeTenant();
    const owner = await actor(t, "owner"), rep = await actor(t, "sales");
    ok(await S.saveSetup(owner, meta, { section: "email", data: { footer: FOOTER, dailyLimit: 25 } }));
    await db(`insert into integrations.mailbox_messages(tenant_id, user_id, provider_key, direction, thread_key) select $1, $2, 'mock', 'out', gen_random_uuid() from generate_series(1, 25)`, [t, rep.userId]);
    const lead = await makeLead(t, rep.userId, addr("limit"));
    expect(await S.sendLeadEmail(rep, meta, { leadId: lead, subject: "Hi", body: "x" })).toMatchObject({ ok: false, error: expect.stringMatching(/today’s limit of 25/) });
    // A teammate's count is their own.
    const rep2 = await actor(t, "sales");
    expect(await S.sendLeadEmail(rep2, meta, { leadId: await makeLead(t, rep2.userId, addr("limit2")), subject: "Hi", body: "x" })).toMatchObject({ ok: true });
  });

  it("lets only the lead's owner (or the business owner) email it, and only people who sell", async () => {
    const lead = await makeLead(a, repA.userId, addr("perm"));
    // A teammate can't even see the lead (the answer doesn't reveal that it exists).
    expect(await S.sendLeadEmail(rep2A, meta, { leadId: lead, subject: "Hi", body: "x" })).toMatchObject({ ok: false, error: "That lead no longer exists." });
    await expect(S.sendLeadEmail(mktA, meta, { leadId: lead, subject: "Hi", body: "x" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(S.connectMailbox(mktA, meta, { preset: "yahoo", address: "m@x.com", password: "p" })).rejects.toBeInstanceOf(ForbiddenError);
    expect(await S.sendLeadEmail(repB, meta, { leadId: lead, subject: "Hi", body: "x" })).toMatchObject({ ok: false, error: "That lead no longer exists." });
    expect(await S.sendLeadEmail(ownerA, meta, { leadId: lead, subject: "Hi", body: "x" })).toMatchObject({ ok: true });
  });
});

describe("IMAP/SMTP mailboxes (app password)", () => {
  beforeAll(() => { process.env.IMAP_SMTP_ADAPTER = "live"; });

  it("checks the sign-in on both servers before saving, keeps the password encrypted and never shows it", async () => {
    const st = await as(repA, (q) => I.myMailbox.status(q));
    expect(st).toMatchObject({ state: "not_connected", choices: [{ key: "ImapSmtp", kind: "app_password" }] });
    expect(st.state === "not_connected" && st.presets.map((p) => p.key)).toEqual(expect.arrayContaining(["yahoo", "icloud", "zoho", "aol", "fastmail", "gmx", "other"]));
    const r = await connectYahoo(repA);
    expect(r).toMatchObject({ ok: true, data: { address: "dana@clinic-mail.com" } });
    expect(dials).toEqual(["smtp.mail.yahoo.com:465", "imap.mail.yahoo.com:993"]);
    expect(smtpLogs.flat().some((l) => l.startsWith("DATA:"))).toBe(false);
    const row = (await db<{ access_ct: string; account_label: string; external_account_id: string }>("select access_ct, account_label, external_account_id from integrations.user_connections where user_id = $1 and provider_key = 'ImapSmtp'", [repA.userId]))[0];
    expect(row.access_ct).not.toContain(APP_PW);
    expect(row.access_ct).not.toContain("yahoo");
    expect(row).toMatchObject({ account_label: "dana@clinic-mail.com", external_account_id: "yahoo" });
    const mine = await as(repA, (q) => I.myMailbox.status(q));
    expect(mine).toMatchObject({ state: "connected", key: "ImapSmtp", label: "Yahoo Mail", address: "dana@clinic-mail.com", readsReplies: true, sentToday: expect.any(Number) });
    expect(JSON.stringify(mine) + JSON.stringify(await as(repA, (q) => UC.listUserConnections(q)))).not.toContain(APP_PW);
    expect((await db<{ action: string }>("select action from platform.audit_log where actor_user_id = $1 and action like '%connect%'", [repA.userId])).map((x) => x.action))
      .toEqual(expect.arrayContaining(["integration.user_connected", "mailbox.connected"]));
  });

  it("refuses internal or IP servers without connecting, and limits wrong-password tries", async () => {
    const rep = await actor(a, "sales");
    for (const host of ["127.0.0.1", "localhost", "mail.internal", "169.254.169.254"]) {
      const r = await S.connectMailbox(rep, meta, { preset: "other", address: "x@corp-mail.com", password: APP_PW, imapHost: host, smtpHost: "smtp.corp-mail.com", smtpPort: 465 });
      expect(r).toMatchObject({ ok: false, field: "imapHost" });
    }
    expect(await S.connectMailbox(rep, meta, { preset: "other", address: "x@corp-mail.com", password: APP_PW, imapHost: "imap.corp-mail.com", smtpHost: "smtp.corp-mail.com", smtpPort: 25 }))
      .toMatchObject({ ok: false, field: "smtpHost" });
    expect(dials).toEqual([]);
    refuse.auth = true;
    for (let i = 0; i < CONNECT_TRIES; i++) expect(await connectYahoo(rep, "wrong")).toMatchObject({ ok: false, field: "password" });
    const before = dials.length;
    refuse.auth = false;
    expect(await connectYahoo(rep)).toMatchObject({ ok: false, error: expect.stringMatching(/Too many tries/) });
    expect(dials.length).toBe(before);
    expect(await as(rep, (q) => I.myMailbox.status(q))).toMatchObject({ state: "not_connected" });
  });

  it("sends from the person's own address with the footer, and keeps only ids and a fingerprint", async () => {
    const to = addr("send");
    const lead = await makeLead(a, repA.userId, to);
    ok(await S.sendLeadEmail(repA, meta, { leadId: lead, subject: "Quick question", body: "Hi Lee,\nFree Tuesday?" }));
    expect(smtpLogs.flat()).toContain(`TLS RCPT TO:<${to}>`);
    expect(smtpLogs.flat()).toContain("TLS MAIL FROM:<dana@clinic-mail.com>");
    const raw = sentData()[0];
    expect(bodyOf(raw)).toBe(`Hi Lee,\r\nFree Tuesday?\r\n\r\n--\r\n${FOOTER.replace(/\n/g, "\r\n")}`);
    const row = (await db<Record<string, unknown>>("select * from integrations.mailbox_messages where lead_id = $1", [lead]))[0];
    expect(row).toMatchObject({ direction: "out", provider_key: "ImapSmtp", recipient_hash: hashSubject("email", to), user_id: repA.userId });
    expect(JSON.stringify(row)).not.toContain(to);
    expect(JSON.stringify(row)).not.toContain("Quick question");
    expect(await db("select 1 from platform.audit_log where action = 'mailbox.email_sent' and target_id = $1", [lead])).toHaveLength(1);
    expect(await as(repA, (q) => I.myMailbox.sentToday(q))).toBeGreaterThanOrEqual(1);
  });

  it("reads replies, puts them on the lead, and a clear stop from the person opts them out everywhere", async () => {
    const to = addr("reply");
    const lead = await makeLead(a, repA.userId, to);
    ok(await S.sendLeadEmail(repA, meta, { leadId: lead, subject: "Intro", body: "Hi" }));
    const mid = (await db<{ message_id: string }>("select message_id from integrations.mailbox_messages where lead_id = $1 and direction = 'out'", [lead]))[0].message_id;
    const colleague = addr("colleague");
    inbox.push({ uid: 7, headers: `Message-ID: <c-${randomUUID()}@acme-prospect.com>\r\nIn-Reply-To: ${mid}\r\nFrom: ${colleague}\r\n\r\n`, body: "stop" });
    inbox.push({ uid: 8, headers: `Message-ID: <r-${randomUUID()}@acme-prospect.com>\r\nIn-Reply-To: ${mid}\r\nFrom: Lee <${to}>\r\n\r\n`, body: "Please stop\r\n\r\nOn Mon, Dana wrote:\r\n> Hi" });
    await db("update integrations.mailbox_state set replies_checked_at = null");
    const r = await I.myMailbox.syncReplies();
    expect(r.failed).toBe(0);
    expect(r.replies).toBeGreaterThanOrEqual(2);
    expect(imapLogs.flat().some((l) => / SELECT /.test(l))).toBe(false);
    expect((await outbox("email.replied", a)).filter((e) => e.payload.leadId === lead)).toHaveLength(2);
    expect((await outbox("prospect.unsubscribed", a)).filter((e) => e.payload.leadId === lead)).toEqual([{ payload: { leadId: lead, channel: "email", source: "mailbox" } }]);
    expect(await withPlatform(PLATFORM_ACTOR, (q) => isOptedOut(q, { email: to }))).toBe(true);
    expect(await withPlatform(PLATFORM_ACTOR, (q) => isOptedOut(q, { email: colleague }))).toBe(false);
    // Seen again on the next run: nothing new.
    await db("update integrations.mailbox_state set replies_checked_at = null");
    await I.myMailbox.syncReplies();
    expect((await outbox("email.replied", a)).filter((e) => e.payload.leadId === lead)).toHaveLength(2);
    await dispatchEvents(200);
    const t = await timeline(lead);
    expect(t.map((x) => x.notes)).toEqual(expect.arrayContaining(["Replied to your email. Read it in your mailbox.", "Replied asking you to stop. Added to your do-not-contact list and the opt-out list."]));
    expect((await db<{ stage: string }>("select stage from sales.leads where id = $1", [lead]))[0].stage).toBe("lost");
    expect(await S.sendLeadEmail(repA, meta, { leadId: lead, subject: "Again", body: "x" })).toMatchObject({ ok: false });
  });

  it("sends a follow-up inside the same thread", async () => {
    const lead = await makeLead(a, repA.userId, addr("thread"));
    ok(await S.sendLeadEmail(repA, meta, { leadId: lead, subject: "Intro", body: "Hi" }));
    ok(await S.sendLeadEmail(repA, meta, { leadId: lead, subject: "Intro", body: "Following up", asReply: true }));
    const rows = await db<{ thread_key: string; message_id: string }>("select thread_key, message_id from integrations.mailbox_messages where lead_id = $1 order by created_at", [lead]);
    expect(new Set(rows.map((r) => r.thread_key)).size).toBe(1);
    const raw = sentData().at(-1)!;
    expect(raw).toContain(`In-Reply-To: ${rows[0].message_id}`);
    expect(raw).toContain("Subject: Re: Intro");
  });

  it("marks the mailbox for reconnecting when the provider refuses the saved password", async () => {
    const rep = await actor(a, "sales");
    ok(await connectYahoo(rep));
    refuse.auth = true;
    const lead = await makeLead(a, rep.userId, addr("expired"));
    expect(await S.sendLeadEmail(rep, meta, { leadId: lead, subject: "Hi", body: "x" })).toMatchObject({ ok: false, error: expect.stringMatching(/Connect it again/) });
    expect(await as(rep, (q) => I.myMailbox.status(q))).toMatchObject({ state: "needs_reconnect" });
    const conn = (await db<{ id: string }>("select id from integrations.user_connections where user_id = $1 and provider_key = 'ImapSmtp'", [rep.userId]))[0].id;
    expect(await db("select 1 from platform.audit_log where action = 'integration.user_connection_expired' and target_id = $1", [conn])).toHaveLength(1);
  });
});

describe("isolation: a mailbox is its owner's alone", () => {
  it("no other business, teammate or the owner can read someone's mailbox rows, even with raw SQL", async () => {
    const lead = await makeLead(a, repA.userId, addr("iso"));
    ok(await S.sendLeadEmail(repA, meta, { leadId: lead, subject: "Hi", body: "x" }));
    for (const who of [repB, rep2A, ownerA]) {
      expect(await as(who, async (q) => (await q.query("select count(*)::int n from integrations.mailbox_messages where user_id = $1", [repA.userId])).rows[0].n)).toBe(0);
      expect(await as(who, async (q) => (await q.query("select count(*)::int n from integrations.mailbox_state where user_id = $1", [repA.userId])).rows[0].n)).toBe(0);
      expect(await as(who, async (q) => (await q.query("select count(*)::int n from integrations.mailbox_messages where user_id <> $1", [who.userId])).rows[0].n)).toBe(0);
    }
    await expect(as(rep2A, (q) => q.query("insert into integrations.mailbox_messages(tenant_id, user_id, provider_key, direction, thread_key) values ($1,$2,'mock','out',gen_random_uuid())", [a, repA.userId])))
      .rejects.toThrow(/row-level security/);
    await expect(as(repB, (q) => q.query("insert into integrations.mailbox_messages(tenant_id, user_id, provider_key, direction, thread_key) values ($1,$2,'mock','out',gen_random_uuid())", [a, repB.userId])))
      .rejects.toThrow(/row-level security/);
    expect(await as(repA, async (q) => (await q.query("select count(*)::int n from integrations.mailbox_messages")).rows[0].n)).toBeGreaterThan(0);
  });

  it("shows the owner who is connected and how much went out today, with no secrets; nobody else gets that view", async () => {
    const team = ok(await S.teamMailboxes(ownerA));
    expect(team).toContainEqual(expect.objectContaining({ userId: repA.userId, label: "Email", address: "dana@clinic-mail.com", status: "active", sentToday: expect.any(Number) }));
    expect(JSON.stringify(team)).not.toMatch(/abcd|password|yahoo\.com|imap|smtp/i);
    await expect(S.teamMailboxes(repA)).rejects.toBeInstanceOf(ForbiddenError);
    expect(await as(repA, async (q) => (await q.query("select count(*)::int n from integrations.mailbox_team_status()")).rows[0].n)).toBe(0);
    expect(ok(await S.teamMailboxes(await actor(b, "owner")))).toEqual([]);
  });

  it("erasing a person removes the fingerprints kept for them", async () => {
    const to = addr("erase");
    const lead = await makeLead(a, repA.userId, to);
    ok(await S.sendLeadEmail(repA, meta, { leadId: lead, subject: "Hi", body: "x" }));
    await withPlatform(PLATFORM_ACTOR, (q) => I.eraseSubjects(q, [hashSubject("email", to)]));
    expect(await db("select 1 from integrations.mailbox_messages where recipient_hash = $1", [hashSubject("email", to)])).toHaveLength(0);
  });
});

describe("Gmail (sign-in) mailboxes", () => {
  beforeAll(() => { process.env.GMAIL_ADAPTER = "live"; });

  it("is offered only once the Google app's client id is set", async () => {
    const rep = await actor(a, "sales");
    const keys = async () => { const s = await as(rep, (q) => I.myMailbox.status(q)); return s.state === "not_connected" ? s.choices.map((c) => c.key) : []; };
    delete process.env.GOOGLE_CALENDAR_CLIENT_ID;
    expect(await keys()).not.toContain("Gmail");
    process.env.GOOGLE_CALENDAR_CLIENT_ID = "google-client";
    expect(await keys()).toContain("Gmail");
  });

  it("sends through the person's own Google sign-in, doesn't read replies yet, and one mailbox per person", async () => {
    process.env.GOOGLE_CALENDAR_CLIENT_ID = "google-client";
    const rep = await actor(a, "sales");
    await as(rep, (q) => UC.saveUserConnection(q, rep, { providerKey: "Gmail", accountLabel: "rep@gmail-user.com", accessToken: "g-access", refreshToken: "g-refresh",
      expiresAt: new Date(Date.now() + 3600_000), scopes: ["https://www.googleapis.com/auth/gmail.send"] }));
    expect(await as(rep, (q) => I.myMailbox.status(q))).toMatchObject({ state: "connected", key: "Gmail", label: "Gmail", readsReplies: false });
    const lead = await makeLead(a, rep.userId, addr("gmail"));
    ok(await S.sendLeadEmail(rep, meta, { leadId: lead, subject: "Hi", body: "x" }));
    expect(gmailCalls.map((c) => c.url)).toEqual(["https://gmail.googleapis.com/gmail/v1/users/me/messages/send"]);
    expect((await db<{ provider_thread_id: string }>("select provider_thread_id from integrations.mailbox_messages where lead_id = $1", [lead]))[0].provider_thread_id).toBe("gt1");
    gmailCalls = [];
    await db("update integrations.mailbox_state set replies_checked_at = null");
    await I.myMailbox.syncReplies();
    expect(gmailCalls).toEqual([]);
    // Switching to an app-password mailbox disconnects Gmail (and wipes its tokens).
    ok(await connectYahoo(rep));
    const g = (await db<{ status: string; access_ct: string }>("select status, access_ct from integrations.user_connections where user_id = $1 and provider_key = 'Gmail'", [rep.userId]))[0];
    expect(g).toEqual({ status: "disconnected", access_ct: "" });
    ok(await S.disconnectMailbox(rep, meta));
    expect(await as(rep, (q) => I.myMailbox.status(q))).toMatchObject({ state: "not_connected" });
  });

  it("sends a test email to the person's own address", async () => {
    const rep = await actor(a, "sales");
    expect(await S.sendTestEmail(rep, meta)).toMatchObject({ ok: false, error: "Connect your mailbox first." });
    ok(await connectYahoo(rep));
    expect(await S.sendTestEmail(rep, meta)).toMatchObject({ ok: true });
    expect(smtpLogs.flat()).toContain("TLS RCPT TO:<dana@clinic-mail.com>");
  });
});
