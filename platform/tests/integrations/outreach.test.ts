import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as I from "@/platform/integrations";
import * as S from "@/products/launch/sales";
import { setCatalogHttp } from "@/platform/integrations/catalog";
import { pollOutreach } from "@/platform/integrations/outreach-poll";
import { setRuntimeClock } from "@/platform/integrations/runtime";
import type { Http } from "@/platform/integrations/adapters/apollo";
import { WEBHOOK_TOKEN_HEADER } from "@/platform/integrations/adapters/saleshandy";
import { dispatchEvents } from "@/shared/events/consume";
import { encryptVault } from "@/shared/security/crypto";
import { isOptedOut } from "@/platform/privacy";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../tests/helpers/fixtures";

/**
 * Email sequences end to end on the database, with Saleshandy's HTTP faked: an owner connects the business's own key,
 * a rep puts a lead in a sequence after confirming the sending rules, webhooks (or polling) bring activity back onto
 * the lead's timeline, and bounces and unsubscribes block the address from every later sequence. Two businesses
 * never see each other's accounts, enrolments or events.
 */
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const meta = { ip: "203.0.113.9", userAgent: "vitest" };
const ok = <T>(r: { ok: true; data: T } | { ok: false; error: string }): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const KEY_A = "sh_live_tenantA_" + "a".repeat(24), KEY_B = "sh_live_tenantB_" + "b".repeat(24), PLATFORM_KEY = "sh_platform_" + "p".repeat(24);

// ---------- A fake Saleshandy, one account per key ----------
type Acct = { sequences: { id: string; title: string; active: boolean; steps: { id: string }[] }[]; unsubscribe: Record<string, string>; prospects: Map<string, string>;
  status: Map<string, string>; dnc: string[]; webhooks: { url: string; headers: Record<string, string> }[]; history: Map<string, { status: string; createdAt: string }[]>; hookOk: boolean };
const accounts = new Map<string, Acct>();
const acct = (): Acct => ({
  sequences: [{ id: "SEQ1", title: "Intro", active: true, steps: [{ id: "ST1" }] }, { id: "SEQ2", title: "Follow-up", active: true, steps: [{ id: "ST2" }] },
    { id: "NOUNSUB", title: "No unsubscribe", active: true, steps: [{ id: "ST3" }] }, { id: "OFF", title: "Paused one", active: false, steps: [{ id: "ST4" }] }],
  unsubscribe: { SEQ1: 'Bye <a href="{{link}}">Unsubscribe</a>', SEQ2: 'Bye <a href="{{link}}">Unsubscribe</a>', OFF: '<a href="{{link}}">x</a>', NOUNSUB: "" },
  prospects: new Map(), status: new Map(), dnc: [], webhooks: [], history: new Map(), hookOk: true,
});
let log: { key: string; method: string; path: string; body: unknown }[] = [];
const http: Http = async (url, init) => {
  const key = init.headers["x-api-key"];
  const a = accounts.get(key);
  const u = new URL(url);
  const path = u.pathname.replace("/v1", "");
  const body = init.body ? JSON.parse(init.body) : undefined;
  log.push({ key, method: init.method, path: path + u.search, body });
  const res = (status: number, b: unknown = {}) => ({ status, headers: { get: () => null }, text: async () => JSON.stringify(b) });
  if (!a) return res(401, { message: "Invalid access token" });
  const m = `${init.method} ${path}`;
  if (m === "GET /sequences") return res(200, { payload: a.sequences });
  if (m === "GET /prospects") { const e = u.searchParams.get("search")!; const id = a.prospects.get(e); return res(200, { payload: id ? [{ id, email: e }] : [] }); }
  if (m === "POST /prospects/import-with-field-name") { const e = body.prospectList[0].Email; a.prospects.set(e, "P-" + e.split("@")[0]); return res(201, { payload: { requestId: "R1" } }); }
  if (m === "GET /prospects/import-status/R1") return res(200, { isCompleted: true });
  let x;
  if ((x = path.match(/^\/sequences\/(\w+)\/contacts$/)) && init.method === "POST") { a.status.set(`${body.contactIds[0]}:${x[1]}`, "active"); return res(200, { message: "ok" }); }
  if ((x = path.match(/^\/sequences\/(\w+)\/settings$/))) return res(200, { payload: [{ code: 1, value: a.unsubscribe[x[1]] ?? "" }] });
  if (m === "POST /email-accounts") return res(200, { emails: [{ status: 1, settings: [{ code: "daily-sending-limit", value: "50" }, { code: "available-quota", value: "31" }] }] });
  if (m === "PATCH /prospects/status") { for (const p of body.prospectAndSequenceIds) a.status.set(`${p.prospectId}:${p.sequenceId}`, body.status); return res(200, { payload: { success: 1, failed: 0 } }); }
  if (m === "POST /webhook/create") { a.webhooks.push({ url: body.webhookUrl, headers: body.headers }); return res(201, { payload: { id: "W" + a.webhooks.length, status: "active" } }); }
  if ((x = path.match(/^\/webhook\/(\w+)$/))) return res(200, { payload: { status: a.hookOk ? "active" : "paused", failed: !a.hookOk } });
  if (m === "GET /dnc") return res(200, { payload: { payload: [{ id: "DNC1" }] } });
  if (m === "POST /dnc") { a.dnc.push(...body.items); return res(201); }
  if ((x = path.match(/^\/prospects\/([^/]+)\/minimal\/sequences$/))) return res(200, { payload: { payload: a.history.get(decodeURIComponent(x[1])) ?? [] } });
  return res(404, { message: "Not found" });
};

let a: string, b: string, c: string;
let ownerA: Actor, repA: Actor, ownerB: Actor, repB: Actor, repC: Actor, admin: Actor;
let leadA: string, leadA2: string, leadC: string;
const emailA = `dana.${randomUUID().slice(0, 6)}@acme.example`, emailA2 = `lee.${randomUUID().slice(0, 6)}@acme.example`;

async function makeLead(t: string, owner: string, email: string) {
  return withPlatform(PLATFORM_ACTOR, async (q) => {
    const tag = randomUUID().slice(0, 8);
    const co = (await q.query<{ id: string }>("insert into sales.companies(tenant_id, ref, name, industry) values ($1,$2,'Acme','Software') returning id", [t, "co-" + tag])).rows[0].id;
    const ct = (await q.query<{ id: string }>("insert into sales.contacts(tenant_id, company_id, ref, name, title, email) values ($1,$2,$3,'Dana Reyes','Ops lead',$4) returning id", [t, co, "p-" + tag, email])).rows[0].id;
    return (await q.query<{ id: string }>("insert into sales.leads(tenant_id, contact_id, company_id, owner_id) values ($1,$2,$3,$4) returning id", [t, ct, co, owner])).rows[0].id;
  });
}
const actor = async (t: string, role: "owner" | "sales"): Promise<Actor> => ({ userId: await makeUser(t, role), tenantId: t, role });
const hookOf = (k: string) => { const w = accounts.get(k)!.webhooks.at(-1)!; return { token: w.url.split("/").pop()!, secret: w.headers[WEBHOOK_TOKEN_HEADER] }; };
const deliver = (k: string, body: unknown, secret?: string) => {
  const h = hookOf(k);
  return I.receiveWebhook({ providerKey: "saleshandy", connectionToken: h.token, raw: JSON.stringify(body), headers: new Headers({ [WEBHOOK_TOKEN_HEADER]: secret ?? h.secret }) });
};
const hook = (event: string, email: string, extra: Record<string, unknown> = {}) => ({ event, prospect: { email }, sequence: { id: "139223", stepNumber: "1" }, ...extra });
const outbox = (type: string, t: string) => db<{ payload: Record<string, unknown> }>("select payload from platform.events_outbox where type = $1 and tenant_id = $2 order by id", [type, t]);
const timeline = (lead: string) => db<{ notes: string; user_id: string | null; kind: string }>("select notes, user_id, kind from sales.activities where lead_id = $1 order by id", [lead]);

beforeAll(async () => {
  process.env.SALESHANDY_ADAPTER = "live";
  process.env.APP_URL = "https://app.example.test";
  setRuntimeClock({ sleep: async () => {} });
  setCatalogHttp(http);
  accounts.set(KEY_A, acct()); accounts.set(KEY_B, acct()); accounts.set(PLATFORM_KEY, acct());
  a = await makeTenant(); b = await makeTenant(); c = await makeTenant();
  ownerA = await actor(a, "owner"); repA = await actor(a, "sales"); ownerB = await actor(b, "owner"); repB = await actor(b, "sales"); repC = await actor(c, "sales");
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  leadA = await makeLead(a, repA.userId, emailA); leadA2 = await makeLead(a, repA.userId, emailA2);
  await makeLead(b, repB.userId, `sam.${randomUUID().slice(0, 6)}@bravo.example`);
  leadC = await makeLead(c, repC.userId, `kim.${randomUUID().slice(0, 6)}@charlie.example`);
});
afterAll(() => { delete process.env.SALESHANDY_ADAPTER; setCatalogHttp(); setRuntimeClock(); });

describe("connecting a business's own sequencer (owner, Company settings)", () => {
  it("only the owner can connect; a salesperson is refused on the server", async () => {
    await expect(I.outreach.connectSequencer(repA, { providerKey: "saleshandy", apiKey: KEY_A })).rejects.toThrow();
  });

  it("takes long keys pasted with line breaks, but refuses one past 16,384 characters before calling the provider", async () => {
    const over = await I.outreach.connectSequencer(ownerA, { providerKey: "saleshandy", apiKey: "k".repeat(16_385) });
    expect(over).toMatchObject({ ok: false, field: "apiKey", error: expect.stringMatching(/longer than any key we accept/) });
    // A long key with a stray line break gets past the format rule (the provider then decides).
    const long = await I.outreach.connectSequencer(ownerA, { providerKey: "saleshandy", apiKey: "sh_wrong_" + "x".repeat(600) + "\n" + "y".repeat(600) });
    expect(JSON.stringify(long)).not.toMatch(/longer than|no spaces|full key/);
  });

  it("refuses a key the provider rejects, and saves nothing", async () => {
    expect(await I.outreach.connectSequencer(ownerA, { providerKey: "saleshandy", apiKey: "sh_wrong_" + "x".repeat(20) })).toMatchObject({ ok: false, field: "apiKey" });
    expect(await db("select 1 from integrations.tenant_connections where tenant_id = $1", [a])).toHaveLength(0);
    const [p] = await db<{ status: string }>("select status from integrations.providers where key = 'saleshandy'");
    expect(p.status).toBe("connected"); // one business's bad key isn't the provider being down
  });

  it("checks the key, stores it encrypted for this business only, and registers a private webhook address", async () => {
    const r = await I.outreach.connectSequencer(ownerA, { providerKey: "saleshandy", apiKey: KEY_A });
    expect(r).toMatchObject({ ok: true, liveUpdates: true });
    const [row] = await db<{ access_ct: string; account_label: string; webhook_external_id: string; webhook_ok: boolean }>(
      "select access_ct, account_label, webhook_external_id, webhook_ok from integrations.tenant_connections where tenant_id = $1 and provider_key = 'saleshandy'", [a]);
    expect(row.access_ct).not.toContain(KEY_A.slice(0, 12));
    expect(row.account_label).toBe("Key ending aaaa");
    expect(row).toMatchObject({ webhook_external_id: "W1", webhook_ok: true });
    const w = accounts.get(KEY_A)!.webhooks[0];
    expect(w.url).toMatch(/^https:\/\/app\.example\.test\/api\/webhooks\/saleshandy\/[A-Za-z0-9_-]{20,}$/);
    expect(w.headers[WEBHOOK_TOKEN_HEADER].length).toBeGreaterThanOrEqual(32);
    expect(JSON.stringify(await db("select metadata from platform.audit_log where tenant_id = $1", [a]))).not.toContain(KEY_A);
    await I.outreach.connectSequencer(ownerB, { providerKey: "saleshandy", apiKey: KEY_B });
  });

  it("shows the owner the connection without any secret, and another business sees only its own", async () => {
    const mine = await withTenant({ tenantId: a, userId: ownerA.userId, role: "owner" }, (q) => I.outreach.sequencerConnections(q));
    expect(mine).toEqual([expect.objectContaining({ providerKey: "saleshandy", providerName: "Saleshandy", connected: true, label: "Key ending aaaa", liveUpdates: true })]);
    expect(JSON.stringify(mine)).not.toContain(KEY_A);
    const theirs = await withTenant({ tenantId: b, userId: ownerB.userId, role: "owner" }, (q) => q.query("select tenant_id from integrations.tenant_connections"));
    expect(new Set(theirs.rows.map((r) => r.tenant_id))).toEqual(new Set([b]));
  });
});

describe("sequence steps on a live sequencer without step editing (3.15)", () => {
  it("never shows the demo steps; the editor says to edit in the sequencer, and saving or creating is refused", async () => {
    const lib = ok(await S.sequenceLibrary(ownerA));
    expect(lib.editing).toBe("none");
    expect(lib.canEdit).toBe(false);
    expect(lib.rows.map((r) => r.name)).toEqual(["Intro", "Follow-up", "No unsubscribe", "Paused one"]);
    expect(lib.rows.every((r) => r.steps === null)).toBe(true);
    const id = lib.rows[0].id;
    expect(ok(await S.sequenceEditor(ownerA, id))).toMatchObject({ editing: "none", steps: null, canEdit: false });
    const meta = { ip: "203.0.113.7", userAgent: "vitest" };
    expect(await S.saveSequence(ownerA, meta, { sequenceId: id, steps: [{ day: 0, channel: "email", message: "Hi" }] })).toMatchObject({ ok: false, error: expect.stringMatching(/sequencer’s own app/) });
    expect(await S.newSequence(ownerA, meta, { name: "New" })).toMatchObject({ ok: false, error: expect.stringMatching(/sequencer’s own app/) });
    expect(await db("select 1 from integrations.demo_sequences where tenant_id = $1", [a])).toHaveLength(0);
  });
});

describe("putting a lead in a sequence (rep)", () => {
  it("shows the rep the business's sequences with no provider name anywhere", async () => {
    const p = ok(await S.sequencePanel(repA, leadA))!;
    expect(p.status.mode).toBe("own");
    expect(p.sequences.map((s) => s.name)).toEqual(["Intro", "Follow-up", "No unsubscribe", "Paused one"]);
    expect(p.blocked).toBeNull();
    expect(JSON.stringify(p)).not.toMatch(/saleshandy/i);
  });

  it("shows sending limits and the unsubscribe check before starting", async () => {
    expect(ok(await S.sequenceReadiness(repA, { leadId: leadA, sequenceId: "SEQ1" }))).toEqual({ mailboxes: 1, dailyLimit: 50, remainingToday: 31, unsubscribeLink: true });
  });

  it("won't start until the rep confirms the sending rules", async () => {
    const r = await S.startSequence(repA, meta, { leadId: leadA, sequenceId: "SEQ1", confirmed: false as unknown as true });
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("Confirm") });
    expect(log.some((l) => l.path.startsWith("/prospects/import"))).toBe(false);
  });

  it("refuses a sequence without an unsubscribe link, or one that's paused, before pushing anyone", async () => {
    log = [];
    expect(await S.startSequence(repA, meta, { leadId: leadA, sequenceId: "NOUNSUB", confirmed: true })).toMatchObject({ ok: false, error: expect.stringContaining("unsubscribe link") });
    expect(await S.startSequence(repA, meta, { leadId: leadA, sequenceId: "OFF", confirmed: true })).toMatchObject({ ok: false, error: expect.stringContaining("paused") });
    expect(log.some((l) => l.method === "POST" && l.path.startsWith("/prospects/import"))).toBe(false);
  });

  it("pushes the prospect, enrols them at the first step, records it on the timeline and in the audit log", async () => {
    log = [];
    expect(await S.startSequence(repA, meta, { leadId: leadA, sequenceId: "SEQ1", confirmed: true })).toMatchObject({ ok: true });
    const pid = accounts.get(KEY_A)!.prospects.get(emailA)!;
    expect(accounts.get(KEY_A)!.status.get(`${pid}:SEQ1`)).toBe("active");
    expect(log.every((l) => l.key === KEY_A)).toBe(true);
    const [en] = await db<{ status: string; sequence_name: string; subject_hash: string; tenant_id: string }>("select status, sequence_name, subject_hash, tenant_id from integrations.outreach_enrolments where lead_id = $1", [leadA]);
    expect(en).toMatchObject({ status: "active", sequence_name: "Intro", tenant_id: a });
    expect(en.subject_hash).not.toContain("@");
    expect((await timeline(leadA)).at(-1)).toMatchObject({ kind: "sequence", notes: "Added to the email sequence “Intro”", user_id: repA.userId });
    expect((await outbox("sequence.enrolled", a)).at(-1)?.payload).toEqual({ leadId: leadA, sequenceId: "SEQ1" });
    expect(await db("select 1 from platform.audit_log where action = 'sequence.started' and tenant_id = $1", [a])).toHaveLength(1);
    expect(await S.startSequence(repA, meta, { leadId: leadA, sequenceId: "SEQ1", confirmed: true })).toMatchObject({ ok: false, error: expect.stringContaining("already") });
  });

  it("keeps another business out: it can't see or change this lead's sequence", async () => {
    expect(ok(await S.sequencePanel(repB, leadA))).toBeNull();
    expect(await S.changeSequence(repB, meta, { leadId: leadA, sequenceId: "SEQ1", change: "pause" })).toMatchObject({ ok: false });
    const rows = await withTenant({ tenantId: b, userId: repB.userId, role: "sales" }, (q) => q.query("select tenant_id from integrations.outreach_enrolments"));
    expect(rows.rows.every((r) => r.tenant_id === b)).toBe(true);
  });

  it("a salesperson can't work another rep's lead", async () => {
    const other = await actor(a, "sales");
    expect(await S.startSequence(other, meta, { leadId: leadA2, sequenceId: "SEQ1", confirmed: true })).toMatchObject({ ok: false, error: "That lead no longer exists." });
  });

  it("pauses, resumes and removes through the provider and says so on the timeline", async () => {
    const pid = accounts.get(KEY_A)!.prospects.get(emailA)!;
    const st = () => accounts.get(KEY_A)!.status.get(`${pid}:SEQ1`);
    expect(await S.changeSequence(repA, meta, { leadId: leadA, sequenceId: "SEQ1", change: "pause" })).toMatchObject({ ok: true });
    expect(st()).toBe("paused");
    expect(await S.changeSequence(repA, meta, { leadId: leadA, sequenceId: "SEQ1", change: "resume" })).toMatchObject({ ok: true });
    expect(st()).toBe("active");
    expect((await timeline(leadA)).slice(-2).map((x) => x.notes)).toEqual(["Sequence paused: “Intro”", "Sequence resumed: “Intro”"]);
  });

  it("tells a business with nothing connected to ask its owner, without calling any provider", async () => {
    log = [];
    const p = ok(await S.sequencePanel(repC, leadC))!;
    expect(p.status.mode).toBe("none");
    expect(await S.startSequence(repC, meta, { leadId: leadC, sequenceId: "SEQ1", confirmed: true })).toMatchObject({ ok: false, error: expect.stringContaining("Company settings") });
    expect(log).toHaveLength(0);
  });
});

describe("activity coming back by webhook", () => {
  it("refuses a delivery without our token header", async () => {
    expect((await deliver(KEY_A, hook("reply-received", emailA), "wrong-" + "x".repeat(30))).status).toBe(401);
  });

  it("lands sends, opens, clicks and replies on the lead's timeline and publishes email.replied", async () => {
    for (const [ev, extra] of [["email-sent", { emailSentAt: "2026-12-04T09:00:00Z" }], ["email-opened", { emailOpenedAt: "2026-12-04T09:05:00Z", openCount: "1" }],
      ["email-link-clicked", { linkClickedAt: "2026-12-04T09:06:00Z", clickCount: "1" }], ["reply-received", { replyReceiveAt: "2026-12-04T10:00:00Z", conversationId: "CONV1" }]] as const)
      expect(await deliver(KEY_A, hook(ev, emailA, extra))).toEqual({ status: 200, outcome: "published" });
    expect((await outbox("email.replied", a)).at(-1)?.payload).toEqual({ leadId: leadA, threadId: "CONV1" });
    expect((await outbox("email.replied", b))).toHaveLength(0);
    expect((await dispatchEvents()).failed).toBe(0);
    const t = await timeline(leadA);
    expect(t.slice(-4).map((x) => x.notes)).toEqual(["Sequence email 1 sent", "Opened a sequence email", "Clicked a link in a sequence email", "Replied to a sequence email"]);
    expect(t.slice(-4).every((x) => x.user_id === null && x.kind === "sequence")).toBe(true);
    const [en] = await db<{ status: string }>("select status from integrations.outreach_enrolments where lead_id = $1", [leadA]);
    expect(en.status).toBe("replied");
    const [l] = await db<{ stage: string; next_step: string }>("select stage, next_step from sales.leads where id = $1", [leadA]);
    expect(l).toMatchObject({ stage: "contacted", next_step: "Answer their reply" });
  });

  it("processes a repeated delivery once and a redelivered event changes nothing", async () => {
    const body = hook("email-opened", emailA, { emailOpenedAt: "2026-12-04T11:00:00Z", openCount: "2" });
    expect((await deliver(KEY_A, body)).outcome).toBe("published");
    expect(await deliver(KEY_A, body)).toEqual({ status: 200, outcome: "duplicate" });
    await dispatchEvents();
    const before = (await timeline(leadA)).length;
    await db("update platform.event_cursors set last_id = 0 where consumer = 'sales.sequence-events'");
    await dispatchEvents();
    expect((await timeline(leadA)).length).toBe(before);
  });

  it("a bounce adds the address to this business's suppression list and the sequencer's do-not-contact list, and blocks every later sequence", async () => {
    expect(await S.startSequence(repA, meta, { leadId: leadA2, sequenceId: "SEQ1", confirmed: true })).toMatchObject({ ok: true });
    expect(await deliver(KEY_A, hook("email-bounced", emailA2, { emailBouncedAt: "2026-12-04T12:00:00Z", bounceReason: "550" }))).toMatchObject({ outcome: "published" });
    expect(accounts.get(KEY_A)!.dnc).toContain(emailA2);
    expect((await outbox("email.bounced", a)).at(-1)?.payload).toEqual({ leadId: leadA2 });
    // Blocked at once, before the timeline consumer has even run.
    expect(await S.startSequence(repA, meta, { leadId: leadA2, sequenceId: "SEQ2", confirmed: true })).toMatchObject({ ok: false, error: expect.stringContaining("bounced") });
    await dispatchEvents();
    expect(await db("select reason from sales.suppressions where tenant_id = $1 and value = $2", [a, emailA2])).toEqual([{ reason: "Bounced" }]);
    expect(ok(await S.sequencePanel(repA, leadA2))!.blocked).toContain("do-not-contact");
    expect(await S.changeSequence(repA, meta, { leadId: leadA2, sequenceId: "SEQ1", change: "resume" })).toMatchObject({ ok: false });
  });

  it("an unsubscribe goes on the shared opt-out list, this business's suppression list, and closes the lead", async () => {
    expect(await deliver(KEY_A, hook("prospect-unsubscribed", emailA, { prospectUnsubscribedAt: "2026-12-04T13:00:00Z" }))).toMatchObject({ outcome: "published" });
    expect(await withTenant({ tenantId: b, userId: repB.userId, role: "sales" }, (q) => isOptedOut(q, { email: emailA }))).toBe(true);
    expect((await outbox("prospect.unsubscribed", a)).at(-1)?.payload).toEqual({ leadId: leadA, channel: "email" });
    await dispatchEvents();
    expect(await db("select reason from sales.suppressions where tenant_id = $1 and value = $2", [a, emailA])).toEqual([{ reason: "Unsubscribed" }]);
    const [l] = await db<{ stage: string; lost_reason: string }>("select stage, lost_reason from sales.leads where id = $1", [leadA]);
    expect(l).toEqual({ stage: "lost", lost_reason: "Unsubscribed" });
    expect(await S.startSequence(repA, meta, { leadId: leadA, sequenceId: "SEQ2", confirmed: true })).toMatchObject({ ok: false });
  });

  it("an address one business pushed means nothing to another business's webhook", async () => {
    expect(await deliver(KEY_B, hook("reply-received", emailA2, { replyReceiveAt: "2026-12-04T14:00:00Z", conversationId: "X" }))).toEqual({ status: 200, outcome: "ignored" });
  });
});

describe("polling when webhooks fail", () => {
  it("reads activity on a schedule for an account whose webhook stopped delivering, once per change", async () => {
    const leadB2 = await makeLead(b, repB.userId, `ola.${randomUUID().slice(0, 6)}@bravo.example`);
    expect(await S.startSequence(repB, meta, { leadId: leadB2, sequenceId: "SEQ1", confirmed: true })).toMatchObject({ ok: true });
    const acc = accounts.get(KEY_B)!;
    acc.hookOk = false;
    await db("update integrations.tenant_connections set webhook_checked_at = now() - interval '2 days' where tenant_id = $1", [b]);
    const [en] = await db<{ external_id: string }>("select external_id from integrations.outreach_enrolments where lead_id = $1", [leadB2]);
    acc.history.set(en.external_id, [{ status: "replied", createdAt: new Date().toISOString() }]);
    expect((await pollOutreach()).events).toBe(1);
    expect((await outbox("email.replied", b)).at(-1)?.payload).toMatchObject({ leadId: leadB2 });
    const [c1] = await db<{ webhook_ok: boolean }>("select webhook_ok from integrations.tenant_connections where tenant_id = $1", [b]);
    expect(c1.webhook_ok).toBe(false);
    await db("update integrations.outreach_enrolments set polled_at = null where lead_id = $1", [leadB2]);
    expect((await pollOutreach()).events).toBe(0); // already shown as replied: no second timeline entry
    await dispatchEvents();
    expect((await timeline(leadB2)).filter((x) => x.notes === "Replied to a sequence email")).toHaveLength(1);
  });

  it("doesn't poll an account whose webhook is delivering", async () => {
    log = [];
    await db("update integrations.tenant_connections set webhook_ok = true, webhook_checked_at = now() where tenant_id = $1", [a]);
    await pollOutreach();
    expect(log.filter((l) => l.key === KEY_A)).toHaveLength(0);
  });
});

describe("a business's key stops working", () => {
  it("marks that business's account for reconnecting without counting against the provider", async () => {
    const t = await makeTenant(), owner = await actor(t, "owner"), rep = await actor(t, "sales");
    const key = "sh_soon_revoked_" + "r".repeat(20);
    accounts.set(key, acct());
    await I.outreach.connectSequencer(owner, { providerKey: "saleshandy", apiKey: key });
    accounts.delete(key);
    const lead = await makeLead(t, rep.userId, `zed.${randomUUID().slice(0, 6)}@zulu.example`);
    expect(await S.startSequence(rep, meta, { leadId: lead, sequenceId: "SEQ1", confirmed: true })).toMatchObject({ ok: false });
    const [c1] = await db<{ status: string }>("select status from integrations.tenant_connections where tenant_id = $1", [t]);
    expect(c1.status).toBe("needs_reconnect");
    const [p] = await db<{ status: string; breaker: string }>("select p.status, s.breaker from integrations.providers p join integrations.provider_state s on s.provider_id = p.id where p.key = 'saleshandy'");
    expect(p).toEqual({ status: "connected", breaker: "closed" });
    expect(ok(await S.sequencePanel(rep, lead))!.status).toMatchObject({ mode: "none", needsReconnect: true });
  });
});

describe("the platform's account, lent by the super admin", () => {
  beforeAll(async () => {
    await db(`insert into integrations.provider_keys(provider_id, prefix, last4, vault_ref) select id, 'sh_', 'pppp', 'vault://providers/saleshandy/production' from integrations.providers where key = 'saleshandy'`);
    await db("insert into integrations.vault_secrets(ref, ciphertext) values ('vault://providers/saleshandy/production', $1)", [encryptVault(PLATFORM_KEY)]);
  });

  it("only the super admin can lend it, and it's audited", async () => {
    await expect(withPlatform({ userId: admin.userId }, (q) => I.outreach.lendPlatformAccount(q, ownerB, { tenantId: c, providerKey: "saleshandy", clientId: "CL1" }))).rejects.toThrow();
    await withPlatform({ userId: admin.userId }, (q) => I.outreach.lendPlatformAccount(q, admin, { tenantId: c, providerKey: "saleshandy", clientId: "CL1" }));
    expect(await db("select 1 from platform.audit_log where action = 'integration.platform_account_lent' and tenant_id = $1", [c])).toHaveLength(1);
  });

  it("serves that business with the platform key, limited to its client, and polls its activity", async () => {
    log = [];
    const p = ok(await S.sequencePanel(repC, leadC))!;
    expect(p.status.mode).toBe("platform");
    const seqCall = log.find((l) => l.path.startsWith("/sequences?"))!;
    expect(seqCall.key).toBe(PLATFORM_KEY);
    expect(seqCall.path).toContain("clientIds=CL1");
    expect(await S.startSequence(repC, meta, { leadId: leadC, sequenceId: "SEQ1", confirmed: true })).toMatchObject({ ok: true });
    log = [];
    await pollOutreach();
    expect(log.some((l) => l.key === PLATFORM_KEY && l.path.includes("/minimal/sequences"))).toBe(true);
  });

  it("can be withdrawn", async () => {
    await withPlatform({ userId: admin.userId }, (q) => I.outreach.withdrawPlatformAccount(q, admin, { tenantId: c }));
    expect(ok(await S.sequencePanel(repC, leadC))!.status.mode).toBe("none");
  });
});

describe("putting a whole list in a sequence", () => {
  it("adds people with a revealed email as the rep's leads and skips anyone blocked", async () => {
    const t = await makeTenant(), owner = await actor(t, "owner"), rep = await actor(t, "sales");
    const key = "sh_list_" + "l".repeat(24);
    accounts.set(key, acct());
    await I.outreach.connectSequencer(owner, { providerKey: "saleshandy", apiKey: key });
    const listId = await withPlatform(PLATFORM_ACTOR, async (q) => {
      const co = (await q.query<{ id: string }>("insert into sales.companies(tenant_id, ref, name, industry) values ($1,'lc','List Co','Software') returning id", [t])).rows[0].id;
      const li = (await q.query<{ id: string }>("insert into sales.lists(tenant_id, name, created_by) values ($1,'Q1',$2) returning id", [t, rep.userId])).rows[0].id;
      for (const [i, email] of [["1", "one@listco.example"], ["2", null], ["3", "blocked@listco.example"]] as const) {
        const ct = (await q.query<{ id: string }>("insert into sales.contacts(tenant_id, company_id, ref, name, email) values ($1,$2,$3,'Person ' || $3,$4) returning id", [t, co, "lc-" + i, email])).rows[0].id;
        await q.query("insert into sales.list_members(tenant_id, list_id, company_id, contact_id) values ($1,$2,$3,$4)", [t, li, co, ct]);
      }
      await q.query("insert into sales.suppressions(tenant_id, value) values ($1, 'blocked@listco.example')", [t]);
      return li;
    });
    const r = ok(await S.startSequenceForList(rep, meta, { listId, sequenceId: "SEQ1", confirmed: true }));
    expect(r).toEqual({ added: 1, skipped: 2, remaining: 0 });
    expect(accounts.get(key)!.prospects.has("one@listco.example")).toBe(true);
    expect(accounts.get(key)!.prospects.has("blocked@listco.example")).toBe(false);
    expect(await db("select 1 from sales.leads where tenant_id = $1 and owner_id = $2", [t, rep.userId])).toHaveLength(1);
    // The lists page: sequences and sending rules without naming the provider, and readiness for this list only.
    const opts = ok(await S.sequenceOptions(rep));
    expect(opts.status.mode).toBe("own");
    expect(JSON.stringify(opts).toLowerCase()).not.toContain("saleshandy");
    expect(ok(await S.listSequenceReadiness(rep, { listId, sequenceId: "SEQ1" }))).toMatchObject({ unsubscribeLink: true });
    expect(await S.listSequenceReadiness(repA, { listId, sequenceId: "SEQ1" })).toMatchObject({ ok: false }); // another business's list
    expect(await S.startSequenceForList(repA, meta, { listId, sequenceId: "SEQ1", confirmed: true })).toMatchObject({ ok: false });
  });
});

describe("the super admin console's view of a business", () => {
  it("shows whether the business has its own account and whether the platform's is lent, to the platform only", async () => {
    const rows = await withPlatform({ userId: admin.userId }, (q) => I.outreach.sequencersForBusiness(q, a));
    expect(rows).toEqual([{ providerKey: "saleshandy", providerName: "Saleshandy", own: "active", lent: false, clientId: null }]);
    const asB = await withTenant({ tenantId: b, userId: ownerB.userId, role: "owner" }, (q) => I.outreach.sequencersForBusiness(q, a));
    expect(asB[0]).toMatchObject({ own: "none", lent: false }); // row-level security: business B can't see A's connection
  });
});
