import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as S from "@/products/launch/sales";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withSystem, withTenant } from "@/shared/db/tenant";
import { isOptedOut, recordOptOut } from "@/platform/privacy";
import { encryptForTenant } from "@/shared/security/crypto";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/**
 * The Inbox (3.7, 3.8): replies sorted by what they need, the words shown only to the person whose mailbox got them,
 * a salesperson limited to their own leads, and "Mark as done" audited.
 */
const meta = { ip: "203.0.113.7", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ok = <T>(r: S.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const FOOTER = "Acme LLC · 1 Main St\nNot interested? Reply “stop”.";

let t: string, owner: Actor, rep: Actor, rep2: Actor, mkt: Actor, outsider: Actor;

async function lead(tenant: string, ownerId: string, name = "Lee Park") {
  const tag = randomUUID().slice(0, 8);
  const co = (await db<{ id: string }>("insert into sales.companies(tenant_id, ref, name, industry) values ($1,$2,'Acme','Software') returning id", [tenant, "co-" + tag]))[0].id;
  const ct = (await db<{ id: string }>("insert into sales.contacts(tenant_id, company_id, ref, name, title, email, verified) values ($1,$2,$3,$4,'Ops lead',$5,true) returning id",
    [tenant, co, "p-" + tag, name, `${tag}@acme-prospect.com`]))[0].id;
  return (await db<{ id: string }>("insert into sales.leads(tenant_id, contact_id, company_id, owner_id) values ($1,$2,$3,$4) returning id", [tenant, ct, co, ownerId]))[0].id;
}
/** A reply on the lead's timeline, as the reply job or the demo data writes it. */
const reply = async (tenant: string, leadId: string, notes: string) =>
  Number((await db<{ id: string }>("insert into sales.activities(tenant_id, lead_id, user_id, kind, notes) values ($1,$2,null,'email',$3) returning id", [tenant, leadId, notes]))[0].id);
/** A reply that arrived in someone's own mailbox, with its words encrypted the way the reply job stores them. */
async function mailboxReply(tenant: string, userId: string, leadId: string, text: string) {
  const id = randomUUID();
  await db(`insert into integrations.mailbox_messages(id, tenant_id, user_id, provider_key, direction, lead_id, thread_key, provider_message_id, snippet_ct)
    values ($1,$2,$3,'ImapSmtp','in',$4,$5,$6,$7)`, [id, tenant, userId, leadId, randomUUID(), "pm-" + id, encryptForTenant(text, tenant, `${id}:mail`)]);
  return reply(tenant, leadId, "Replied to your email. Read it in your mailbox.");
}

beforeAll(async () => {
  t = await makeTenant();
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  rep = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  rep2 = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  mkt = { userId: await makeUser(t, "marketing_lead"), tenantId: t, role: "marketing_lead" };
  const o = await makeTenant();
  outsider = { userId: await makeUser(o, "sales"), tenantId: o, role: "sales" };
  ok(await S.saveSetup(owner, meta, { section: "email", data: { footer: FOOTER } }));
});

describe("sorting replies", () => {
  it.each([
    ["Hi Alex, timing is actually good. What would a pod cost us?", "interested"],
    ["Happy to chat next week. Tuesday or Wednesday works.", "meeting"],
    ["We tried an agency last year and it went badly. Not keen to repeat that.", "objection"],
    ["You should also loop in Priyanka Nair, our VP Platform.", "referral"],
    ["I am out of the office until Monday with limited access to email.", "ooo"],
    ["Please remove me from your list.", "unsub"],
    ["Delivery has failed to these recipients", "bounce"],
    ["Do you do HIPAA work?", "question"],
    ["Not the right time, maybe next quarter.", "notnow"],
    ["Thanks", "other"],
    // Declines were read as buying signals because the words "interested" and "sounds good" appear in them (23 Dec 2026 review).
    ["Not interested.", "objection"],
    ["We’re not really interested, thanks.", "objection"],
    ["I don't think we would be interested in this", "objection"],
    ["No thanks, we'll pass on this one", "objection"],
    ["Not interested in a call next week", "objection"],
    ["Not interested right now, maybe next quarter", "notnow"],
    ["Not sure yet but interested, send me the details", "interested"],
    ["Don't worry, we're still interested", "interested"],
    // Asking us to stop calling or texting is a stop request too, whatever the channel it came in on.
    ["Stop calling me", "unsub"],
    ["Please stop texting us.", "unsub"],
    ["Don’t call me again", "unsub"],
    ["Hello, kindly take us off your list. We have no need for this and never signed up for it.", "unsub"],
    ["Do not contact me at this address", "unsub"],
    ["Please do not contact me in the future.", "unsub"],
    ["Don't email me at this address again", "unsub"],
    ["Do not contact.", "unsub"],
    ["Do not contact this office again", "unsub"],
    ["dont contact me again, we are busy", "unsub"],
    ["Don't call me on Tuesday, Wednesday at 3pm works", "meeting"],
    ["We stop messages at 5pm, let's talk tomorrow", "meeting"],
    ["Don't worry I'm interested", "interested"],
  ])("“%s” is %s", (text, kind) => {
    expect(S.classifyReply(text).kind).toBe(kind);
  });

  it("pulls out questions and price talk, and puts each kind in the right tabs", () => {
    const r = S.classifyReply("Sounds good. What does it cost per month? Can you start in May?");
    expect(r.facts).toEqual(expect.arrayContaining(["Asked: What does it cost per month?", "Asked: Can you start in May?", "Talks about price or budget"]));
    expect(S.tabsFor("interested", false)).toEqual(["all", "need", "interested"]);
    expect(S.tabsFor("ooo", false)).toEqual(["all", "ooo"]);
    expect(S.tabsFor("question", true)).toEqual(["all", "handled", "questions"]);
  });
});

describe("a stop request in someone's own words", () => {
  it("stays with a person until the opt-out is really recorded, then says it is", async () => {
    const l = await lead(t, rep.userId, "Grace Bello");
    const id = await reply(t, l, "Replied: Hello, kindly take us off your list. We have no need for this and never signed up for it.");
    const find = async () => ok(await S.inbox(rep)).items.find((i) => i.id === id)!;
    // Nothing has put them on the list yet, so it must not claim to be done.
    expect(await find()).toMatchObject({ kind: "unsub", optedOut: false, tabs: expect.arrayContaining(["need", "optout"]) });
    ok(await S.markOptedOut(rep, meta, { leadId: l }));
    const after = await find();
    expect(after).toMatchObject({ kind: "unsub", optedOut: true });
    expect(after.tabs).not.toContain("need");
  });
});

describe("an opt-out covers every address we hold", () => {
  it("isn't done while the email can still be written to, even if the phone was stopped before", async () => {
    const l = await lead(t, rep.userId, "Femi Cole");
    const phone = "+1212555" + String(Math.floor(Math.random() * 9000) + 1000);
    await db("update sales.contacts set phone = $2 where id = (select contact_id from sales.leads where id = $1)", [l, phone]);
    await withTenant({ tenantId: t, userId: rep.userId, role: "sales" }, (q) => recordOptOut(q, { phone, note: "Replied STOP to a text" }));
    const id = await reply(t, l, "Replied: Please unsubscribe me from all of these, I have asked twice before and nobody has answered.");
    const find = async () => ok(await S.inbox(rep)).items.find((i) => i.id === id)!;
    expect((await find()).optedOut).toBe(false);
    ok(await S.markOptedOut(rep, meta, { leadId: l }));
    expect((await find()).optedOut).toBe(true);
  });

  it("blocks the phone too when an email reply asks us not to call", async () => {
    const l = await lead(t, rep.userId, "Ngozi Obi");
    const phone = "+1212556" + String(Math.floor(Math.random() * 9000) + 1000);
    await db("update sales.contacts set phone = $2 where id = (select contact_id from sales.leads where id = $1)", [l, phone]);
    const send = (id: number, channel: "email" | "call") => withSystem(t, (q) => S.applySequenceEvent(q, { id, type: "prospect.unsubscribed", tenantId: t, payload: { leadId: l, channel, source: "mailbox" } } as never));
    const blocked = () => withTenant({ tenantId: t, userId: rep.userId, role: "sales" }, (q) => isOptedOut(q, { phone }));
    await send(9_000_000_001, "email");
    expect(await blocked()).toBe(false);
    await send(9_000_000_002, "call");
    expect(await blocked()).toBe(true);
  });
});

describe("who sees which replies", () => {
  it("refuses people outside sales, on the server", async () => {
    await expect(S.inbox(mkt)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(S.markReplyDone(mkt, meta, { activityId: 1, done: true })).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("shows a salesperson only their own leads' replies, the owner everyone's, and no other business", async () => {
    const mine = await lead(t, rep.userId, "Tomás Ortega");
    const theirs = await lead(t, rep2.userId, "Aisha Bello");
    const a1 = await reply(t, mine, "Replied: Timing is actually good. What would it cost?");
    const a2 = await reply(t, theirs, "Replied: Happy to chat next week. Tuesday works.");
    const forRep = ok(await S.inbox(rep)).items.map((i) => i.id);
    expect(forRep).toContain(a1);
    expect(forRep).not.toContain(a2);
    const forOwner = ok(await S.inbox(owner)).items;
    expect(forOwner.map((i) => i.id)).toEqual(expect.arrayContaining([a1, a2]));
    expect(forOwner.find((i) => i.id === a2)).toMatchObject({ kind: "meeting", ownerName: expect.any(String), source: "demo" });
    expect(ok(await S.inbox(owner, { box: rep2.userId })).items.map((i) => i.id)).toEqual([a2]);
    expect(ok(await S.inbox(outsider)).items).toEqual([]);
    expect(ok(await S.inbox(rep)).boxes).toEqual([{ k: "mine", l: "My mailbox" }]);
  });

  it("shows a reply's words to the person whose mailbox got it, and only a note to the owner", async () => {
    const l = await lead(t, rep.userId, "Laura Becker");
    const id = await mailboxReply(t, rep.userId, l, "Do you do HIPAA work? And are your engineers US-based?");
    const r = ok(await S.inbox(rep)).items.find((i) => i.id === id)!;
    expect(r).toMatchObject({ text: "Do you do HIPAA work? And are your engineers US-based?", kind: "question", source: "mailbox", textNote: null });
    const o = ok(await S.inbox(owner)).items.find((i) => i.id === id)!;
    expect(o.text).toBeNull();
    expect(o.textNote).toMatch(/mailbox\. Only they can read it here\./);
    expect(o.kind).toBe("other");
    const stored = (await db<{ snippet_ct: string }>("select snippet_ct from integrations.mailbox_messages where lead_id = $1", [l]))[0].snippet_ct;
    expect(stored).not.toContain("HIPAA");
  });

  it("keeps what someone sends, encrypted, and shows it in their own conversation", async () => {
    const l = await lead(t, rep.userId, "Ben Carter");
    ok(await S.sendLeadEmail(rep, meta, { leadId: l, subject: "Hello", body: "Hi Ben, free for a call on Tuesday?" }));
    const row = (await db<{ snippet_ct: string }>("select snippet_ct from integrations.mailbox_messages where lead_id = $1 and direction = 'out'", [l]))[0];
    expect(row.snippet_ct).toBeTruthy();
    expect(row.snippet_ct).not.toContain("Tuesday");
    const id = await mailboxReply(t, rep.userId, l, "Tuesday works. Looking forward to it.");
    const th = ok(await S.inboxThread(rep, id))!;
    expect(th.messages.map((m) => [m.out, m.text.split("\n")[0]])).toEqual([[true, "Hi Ben, free for a call on Tuesday?"], [false, "Tuesday works. Looking forward to it."]]);
    expect(ok(await S.inboxThread(rep2, id))).toBeNull();
  });
});

describe("mark as done", () => {
  it("moves a reply to Handled, audited, and back again", async () => {
    const l = await lead(t, rep.userId, "Owen Price");
    const id = await reply(t, l, "Replied: Not keen, we already have an agency.");
    expect(ok(await S.markReplyDone(rep, meta, { activityId: id, done: true })) ).toBeUndefined();
    expect(ok(await S.inbox(rep)).items.find((i) => i.id === id)).toMatchObject({ done: true, tabs: expect.arrayContaining(["handled"]) });
    expect(await db("select 1 from platform.audit_log where tenant_id = $1 and action = 'inbox.reply_done' and target_id = $2", [t, l])).toHaveLength(1);
    ok(await S.markReplyDone(rep, meta, { activityId: id, done: false }));
    expect(ok(await S.inbox(rep)).items.find((i) => i.id === id)!.tabs).toContain("need");
  });

  it("refuses a salesperson marking a colleague's reply, and anything that isn't a reply", async () => {
    const l = await lead(t, rep2.userId);
    const id = await reply(t, l, "Replied: Sounds good.");
    expect(await S.markReplyDone(rep, meta, { activityId: id, done: true })).toEqual({ ok: false, error: "That reply no longer exists." });
    const note = Number((await db<{ id: string }>("insert into sales.activities(tenant_id, lead_id, user_id, kind, notes) values ($1,$2,$3,'note','hi') returning id", [t, l, rep2.userId]))[0].id);
    expect(await S.markReplyDone(rep2, meta, { activityId: note, done: true })).toEqual({ ok: false, error: "That reply no longer exists." });
    expect(await S.markReplyDone(outsider, meta, { activityId: id, done: true })).toEqual({ ok: false, error: "That reply no longer exists." });
  });
});
