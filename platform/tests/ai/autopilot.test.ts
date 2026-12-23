import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { randomUUID } from "node:crypto";
import * as AP from "@/platform/ai/autopilot";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser, seedPriceBook } from "../../../tests/helpers/fixtures";

/**
 * Autopilot: approval only. Permissions on the server (owner sets the company, reps only their own level), tenant
 * isolation, nothing sent without a person, each piece of work queued once, and sends follow consent and guardrails.
 */
const meta = { ip: "203.0.113.9", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ok = <T>(r: { ok: true; data: T } | { ok: false; error: string }): T => { if (!r.ok) throw new Error(r.error); return r.data; };

let t: string, o: string, owner: Actor, rep: Actor, rep2: Actor, mkt: Actor, outsider: Actor;

async function business(label: string) {
  const id = await makeTenant(`${label} ${randomUUID().slice(0, 4)}`);
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, 500, 'seed', 'opening')", [id]);
  await db("insert into billing.accounts(tenant_id) values ($1)", [id]);
  // Sends at any hour on any day, so the test doesn't depend on the clock.
  await db("insert into ai.autopilot(tenant_id, limits, rules) values ($1, '{\"startH\":0,\"endH\":24}'::jsonb, '{\"weekend\":true}'::jsonb)", [id]);
  await db(`insert into sales.setup(tenant_id, data) values ($1, '{"email":{"footer":"Test Co · 1 Main St, Austin TX 78701. Reply stop to opt out.","dailyLimit":"50"}}'::jsonb)`, [id]);
  return id;
}
async function makeLead(tenant: string, ownerId: string, who: string, opts: { stage?: string; email?: boolean; phone?: boolean; createdDaysAgo?: number } = {}) {
  const tag = randomUUID().slice(0, 8);
  const co = (await db<{ id: string }>("insert into sales.companies(tenant_id, ref, name, industry, city) values ($1,$2,$3,'Dental clinics','Austin, TX') returning id", [tenant, "c-" + tag, `${who} Co`]))[0].id;
  const ct = (await db<{ id: string }>("insert into sales.contacts(tenant_id, company_id, ref, name, title, email, phone, verified) values ($1,$2,$3,$4,'Owner',$5,$6,true) returning id",
    [tenant, co, "p-" + tag, who, opts.email === false ? null : `${tag}@example.test`, opts.phone ? "+1 512 555 0" + tag.replace(/\D/g, "0").slice(0, 3) : null]))[0].id;
  return (await db<{ id: string }>("insert into sales.leads(tenant_id, contact_id, company_id, owner_id, stage, created_at) values ($1,$2,$3,$4,$5, now() - make_interval(days => $6)) returning id",
    [tenant, ct, co, ownerId, opts.stage ?? "contacted", opts.createdDaysAgo ?? 0]))[0].id;
}
const meetingFor = (tenant: string, lead: string, ownerId: string) =>
  db("insert into sales.meetings(tenant_id, lead_id, owner_id, title, starts_at, ends_at, time_zone) values ($1,$2,$3,'Discovery', now() + interval '1 day', now() + interval '1 day 30 minutes', 'America/Chicago')", [tenant, lead, ownerId]);

beforeAll(async () => {
  await seedPriceBook();
  t = await business("Autopilot Co");
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  rep = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  rep2 = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  mkt = { userId: await makeUser(t, "marketing_lead"), tenantId: t, role: "marketing_lead" };
  o = await business("Other Co");
  outsider = { userId: await makeUser(o, "owner"), tenantId: o, role: "owner" };
});

describe("Autopilot permissions", () => {
  it("is refused on the server to anyone without the sales workspace", async () => {
    await expect(AP.settings(mkt)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(AP.queue(mkt)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(AP.setPaused(mkt, meta, { paused: true })).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("lets only the owner pause, change guardrails or publish team presets, and audits each change", async () => {
    expect(await AP.setPaused(rep, meta, { paused: true })).toEqual({ ok: false, error: "Only the owner changes Autopilot for the company." });
    expect(await AP.saveGuardrails(rep, meta, { limits: { mail: 10 } })).toMatchObject({ ok: false });
    expect(await AP.saveTeamPreset(rep, meta, { label: "Mine", touches: 2, gap: 2, tone: "Direct", channel: "Email only", length: "Short" })).toMatchObject({ ok: false });
    expect((await AP.saveGuardrails(owner, meta, { limits: { mail: 60, startH: 0, endH: 24 }, rules: { weekend: true, optout: false } })).ok).toBe(true);
    const s = ok(await AP.settings(rep));
    expect(s.limits.mail).toBe(60);
    expect(s.rules.optout).toBe(true); // locked rules stay on
    expect(s.canManage).toBe(false);
    const a = await db<{ action: string }>("select action from platform.audit_log where tenant_id = $1 and action like 'autopilot.%'", [t]);
    expect(a.map((x) => x.action)).toContain("autopilot.guardrails_changed");
  });

  it("never allows Auto for anything that reaches a prospect, and keeps reps under the company ceiling", async () => {
    expect(await AP.setAutonomy(owner, meta, { action: "send", level: "auto" })).toEqual({ ok: false, error: AP.AUTO_OFF });
    expect(await AP.setAutonomy(owner, meta, { action: "sms", level: "auto" })).toEqual({ ok: false, error: AP.AUTO_OFF });
    expect((await AP.setAutonomy(owner, meta, { action: "stage", level: "suggest" })).ok).toBe(true);
    expect(await AP.setAutonomy(rep, meta, { action: "stage", level: "approve" })).toEqual({ ok: false, error: "Above the company ceiling" });
    expect((await AP.setAutonomy(rep, meta, { action: "reply", level: "off" })).ok).toBe(true);
    expect(ok(await AP.settings(rep)).mine.reply).toBe("off");
    expect(ok(await AP.settings(rep2)).mine.reply).toBe("approve"); // one rep's choice is theirs alone
    expect((await AP.setAutonomy(rep, meta, { action: "reply", level: "approve" })).ok).toBe(true);
  });
});

describe("Autopilot queue", () => {
  beforeEach(async () => { await db("update ai.autopilot set paused = false where tenant_id = $1", [t]); });

  it("queues a stage change once for a lead with a booked meeting, for its owner only, and never across businesses", async () => {
    const lead = await makeLead(t, rep.userId, "Mia Stage");
    await meetingFor(t, lead, rep.userId);
    const theirs = await makeLead(o, outsider.userId, "Olly Other");
    await meetingFor(o, theirs, outsider.userId);
    await AP.runAutopilot(50, [t, o]);
    await AP.runAutopilot(50, [t, o]); // a second run doesn't queue it again
    const mine = ok(await AP.queue(rep)).filter((i) => i.leadId === lead);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ kind: "stage", type: "Stage change", okLabel: "Approve" });
    expect(ok(await AP.queue(rep2)).some((i) => i.leadId === lead)).toBe(false);
    expect(ok(await AP.queue(owner)).some((i) => i.leadId === lead)).toBe(true);
    expect(ok(await AP.queue(owner)).some((i) => i.leadId === theirs)).toBe(false);
    expect(await AP.approve(outsider, meta, { suggestionId: mine[0].id })).toEqual({ ok: false, error: "That draft no longer exists." });
    expect(await AP.approve(rep2, meta, { suggestionId: mine[0].id })).toEqual({ ok: false, error: "That draft no longer exists." });
    // Nothing changed until a person approved it.
    expect((await db<{ stage: string }>("select stage from sales.leads where id = $1", [lead]))[0].stage).toBe("contacted");
    const r = await AP.approve(rep, meta, { suggestionId: mine[0].id });
    expect(r.ok).toBe(true);
    expect((await db<{ stage: string }>("select stage from sales.leads where id = $1", [lead]))[0].stage).toBe("meeting");
    expect(await AP.approve(rep, meta, { suggestionId: mine[0].id })).toEqual({ ok: false, error: "That draft was already approved." });
  });

  it("queues nothing for a person whose Autopilot is switched off (S-426)", async () => {
    const lead = await makeLead(t, rep2.userId, "Quinn Quiet"), other = await makeLead(t, rep.userId, "Ola On");
    for (const [l, u] of [[lead, rep2], [other, rep]] as const) await meetingFor(t, l, u.userId);
    await db("update identity.users set parts_off = '{launch.sales.autopilot}' where id = $1", [rep2.userId]);
    await AP.runAutopilot(50, [t]);
    await db("update identity.users set parts_off = null where id = $1", [rep2.userId]);
    const q = ok(await AP.queue(owner));
    expect(q.some((i) => i.leadId === lead)).toBe(false);
    expect(q.some((i) => i.leadId === other)).toBe(true);
  });

  it("queues nothing while paused", async () => {
    await AP.setPaused(owner, meta, { paused: true });
    const lead = await makeLead(t, rep.userId, "Pat Paused");
    await meetingFor(t, lead, rep.userId);
    await AP.runAutopilot(50, [t, o]);
    expect(ok(await AP.queue(rep)).some((i) => i.leadId === lead)).toBe(false);
    await AP.setPaused(owner, meta, { paused: false });
  });

  it("drafts texts only for people who agreed to them, with the opt-out line, and sends nothing on its own", async () => {
    const yes = await makeLead(t, rep.userId, "Sam Yes", { phone: true });
    const no = await makeLead(t, rep.userId, "Nora No", { phone: true });
    for (const l of [yes, no]) await db("insert into sales.activities(tenant_id, lead_id, user_id, kind, notes, at) values ($1,$2,$3,'email','Emailed', now() - interval '3 days')", [t, l, rep.userId]);
    await db("update sales.leads set sms_consent_at = now(), sms_consent_by = $2 where id = $1", [yes, rep.userId]);
    await AP.runAutopilot(50, [t, o]);
    const q = ok(await AP.queue(rep));
    const sms = q.find((i) => i.leadId === yes && i.kind === "sms");
    expect(sms?.body).toContain("Reply STOP to opt out.");
    expect(q.some((i) => i.leadId === no && i.kind === "sms")).toBe(false);
    expect((await db<{ n: number }>("select count(*)::int n from integrations.texts where tenant_id = $1", [t]))[0].n).toBe(0);
    // Consent cleared after it was queued: approving is refused and the draft goes back in the queue.
    await db("update sales.leads set sms_consent_at = null where id = $1", [yes]);
    const r = await AP.approve(rep, meta, { suggestionId: sms!.id });
    expect(r.ok).toBe(false);
    expect(ok(await AP.queue(rep)).some((i) => i.id === sms!.id)).toBe(true);
  });

  it("asks the owner, not the rep, before reassigning idle leads, and moves them when approved", async () => {
    const a = await makeLead(t, rep2.userId, "Idle One", { stage: "new", createdDaysAgo: 3 });
    const b = await makeLead(t, rep2.userId, "Idle Two", { stage: "new", createdDaysAgo: 3 });
    await AP.runAutopilot(50, [t, o]);
    const item = ok(await AP.queue(owner)).find((i) => i.kind === "reassign");
    expect(item).toBeTruthy();
    expect(ok(await AP.queue(rep2)).some((i) => i.kind === "reassign")).toBe(false);
    const r = await AP.approve(owner, meta, { suggestionId: item!.id });
    expect(r.ok).toBe(true);
    const owners = await db<{ owner_id: string }>("select owner_id from sales.leads where id = any($1::uuid[])", [[a, b]]);
    expect(owners.every((x) => x.owner_id !== rep2.userId)).toBe(true);
  });

  it("starts an automatic follow-up whose first message waits for approval, once per lead", async () => {
    const lead = await makeLead(t, rep.userId, "Fran Follow");
    const input = { leadId: lead, preset: "nurture", label: "Post-call nurture", touches: 3, gap: 2, tone: "Friendly" as const, channel: "Email only" as const, length: "Short" as const };
    const r = await AP.startAutoFollowUp(rep, meta, input);
    expect(r.ok).toBe(true);
    const drafts = ok(await AP.queue(rep)).filter((i) => i.leadId === lead && i.kind === "follow_up");
    expect(drafts).toHaveLength(1);
    expect(drafts[0].why).toContain("follow-up 1 of 3");
    expect((await AP.startAutoFollowUp(rep, meta, input)).ok).toBe(false);
    expect(await AP.startAutoFollowUp(rep2, meta, input)).toEqual({ ok: false, error: "That lead no longer exists." }); // the database hides a colleague's lead
    expect((await AP.startAutoFollowUp(rep, meta, { ...input, touches: 12 })).ok).toBe(false);
    // Approving sends it from the rep's mailbox (the demo mailbox here) and logs it on the lead.
    const sent = await AP.approve(rep, meta, { suggestionId: drafts[0].id, subject: "Quick follow-up", body: "Hi Fran, thanks for the call." });
    expect(sent).toEqual({ ok: true, message: "Approved. Demo mailbox: nothing was really sent.", data: undefined });
    const acts = await db<{ notes: string }>("select notes from sales.activities where lead_id = $1 and kind = 'email'", [lead]);
    expect(acts.some((a) => a.notes.includes("Quick follow-up"))).toBe(true);
    expect((await AP.stopAutoFollowUp(rep, meta, { leadId: lead })).ok).toBe(true);
  });

  it("an Email + SMS follow-up takes turns: a text for people who agreed, an email for the rest", async () => {
    const yes = await makeLead(t, rep.userId, "Tess Texts", { phone: true }), no = await makeLead(t, rep.userId, "Nate Notext", { phone: true });
    await db("update sales.leads set sms_consent_at = now(), sms_consent_by = $2 where id = $1", [yes, rep.userId]);
    // Emailed 3 days ago: the separate "no reply to the email" text must not come on top of the run's own.
    for (const leadId of [yes, no]) {
      ok(await AP.startAutoFollowUp(rep, meta, { leadId, preset: "book", label: "Mixed", touches: 3, gap: 2, tone: "Direct", channel: "Email + SMS", length: "Short" }));
      await db("insert into sales.activities(tenant_id, lead_id, user_id, kind, notes, at) values ($1,$2,$3,'email','Emailed', now() - interval '3 days')", [t, leadId, rep.userId]);
    }
    const mine = async (leadId: string) => ok(await AP.queue(rep)).filter((i) => i.leadId === leadId).map((i) => i.kind).sort();
    expect(await mine(yes)).toEqual(["follow_up"]);
    const due = () => db("update ai.auto_followups set next_at = now() where lead_id = any($1::uuid[])", [[yes, no]]);
    await due(); await AP.runAutopilot(50, [t]);
    expect(await mine(yes)).toEqual(["follow_up", "sms"]);
    expect(await mine(no)).toEqual(["follow_up", "follow_up"]);
    const text = ok(await AP.queue(rep)).find((i) => i.leadId === yes && i.kind === "sms")!;
    expect(text.why).toContain("follow-up 2 of 3");
    expect(text.body).toContain("Reply STOP to opt out.");
    // Nothing went out: a person approves each one. The third touch is an email again.
    expect((await db<{ n: number }>("select count(*)::int n from integrations.texts where tenant_id = $1", [t]))[0].n).toBe(0);
    await due(); await AP.runAutopilot(50, [t]);
    expect(await mine(yes)).toEqual(["follow_up", "follow_up", "sms"]);
  });

  it("an Email + SMS follow-up stays on email when the rep may not text", async () => {
    const lead = await makeLead(t, rep.userId, "Omar Off", { phone: true });
    await db("update sales.leads set sms_consent_at = now(), sms_consent_by = $2 where id = $1", [lead, rep.userId]);
    ok(await AP.startAutoFollowUp(rep, meta, { leadId: lead, preset: "book", label: "Mixed", touches: 2, gap: 2, tone: "Direct", channel: "Email + SMS", length: "Short" }));
    await db("update ai.auto_followups set next_at = now() where lead_id = $1", [lead]);
    await db("update identity.users set services = '{sales,voice}' where id = $1", [rep.userId]);
    await AP.runAutopilot(50, [t]);
    await db("update identity.users set services = null where id = $1", [rep.userId]);
    expect(ok(await AP.queue(rep)).filter((i) => i.leadId === lead).map((i) => i.kind)).toEqual(["follow_up", "follow_up"]);
  });

  it("refuses sends outside the send window", async () => {
    await AP.saveGuardrails(owner, meta, { limits: { startH: 0, endH: 1 } });
    const lead = await makeLead(t, rep.userId, "Wendy Window");
    await AP.startAutoFollowUp(rep, meta, { leadId: lead, preset: "book", label: "Book the meeting", touches: 1, gap: 1, tone: "Direct", channel: "Email only", length: "Short" });
    const d = ok(await AP.queue(rep)).find((i) => i.leadId === lead)!;
    const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", hour: "numeric", hourCycle: "h23" }).format(new Date()));
    const r = await AP.approve(rep, meta, { suggestionId: d.id });
    if (hour >= 1) expect(r).toMatchObject({ ok: false, error: expect.stringContaining("send between 0:00 and 1:00") });
    await AP.saveGuardrails(owner, meta, { limits: { startH: 0, endH: 24 } });
  });
});
