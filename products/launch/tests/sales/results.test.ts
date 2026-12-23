/**
 * The numbers an owner runs the business on: what is open, what was won and when, and what the events say happened.
 * The 23 Dec 2026 review found a deal counted as won again each time someone edited it, a no-show published as a
 * booked meeting, an owner dashboard that always said "0 deals", and an export with no rows.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as S from "@/products/launch/sales";
import * as B from "@/platform/business/commands";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser, seedPriceBook } from "../../../../tests/helpers/fixtures";

const meta = { ip: "203.0.113.7", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ok = <T>(r: S.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };

type Biz = { t: string; name: string; owner: Actor; rep: Actor; rep2: Actor; mkt: Actor };
async function biz(): Promise<Biz> {
  const name = `Results ${randomUUID().slice(0, 6)}`;
  const t = await makeTenant(name);
  await db("insert into billing.accounts(tenant_id) values ($1)", [t]);
  const user = async (role: Actor["role"]): Promise<Actor> => ({ userId: await makeUser(t, role), tenantId: t, role });
  return { t, name, owner: await user("owner"), rep: await user("sales"), rep2: await user("sales"), mkt: await user("marketing_lead") };
}
async function lead(b: Biz, ownerId: string, name = "Lee Park", company = "Acme") {
  const tag = randomUUID().slice(0, 8);
  const co = (await db<{ id: string }>("insert into sales.companies(tenant_id, ref, name, industry) values ($1,$2,$3,'Software') returning id", [b.t, "co-" + tag, company]))[0].id;
  const ct = (await db<{ id: string }>("insert into sales.contacts(tenant_id, company_id, ref, name, title, email, verified) values ($1,$2,$3,$4,'Ops lead',$5,true) returning id",
    [b.t, co, "p-" + tag, name, `${tag}@acme-prospect.com`]))[0].id;
  return (await db<{ id: string }>("insert into sales.leads(tenant_id, contact_id, company_id, owner_id) values ($1,$2,$3,$4) returning id", [b.t, ct, co, ownerId]))[0].id;
}
const events = (type: string, key: string, id: string) => db<{ payload: Record<string, unknown> }>(`select payload from platform.events_outbox where type = $1 and payload->>$2 = $3`, [type, key, id]);

beforeAll(async () => { await seedPriceBook(); });

describe("a deal is won once", () => {
  it("publishes deal.won when it is won, not again when its value is corrected", async () => {
    const b = await biz();
    const id = await lead(b, b.rep.userId);
    ok(await S.moveStage(b.rep, meta, { leadId: id, stage: "won", value: 1200 }));
    ok(await S.moveStage(b.rep, meta, { leadId: id, stage: "won", value: 1500 }));
    expect((await events("deal.won", "dealId", id)).map((e) => e.payload.value)).toEqual([1200]);
    expect(ok(await S.leadDetail(b.rep, id))!.lead.valueCents).toBe(150_000);
  });

  it("publishes deal.lost once, even when the reason is edited", async () => {
    const b = await biz();
    const id = await lead(b, b.rep.userId);
    ok(await S.moveStage(b.rep, meta, { leadId: id, stage: "lost", lostReason: "Too expensive" }));
    ok(await S.moveStage(b.rep, meta, { leadId: id, stage: "lost", lostReason: "Chose a rival", value: 10 }));
    expect(await events("deal.lost", "dealId", id)).toHaveLength(1);
  });
});

describe("when a deal was won", () => {
  it("keeps the day it was won when someone later adds a note or hands the lead on", async () => {
    const b = await biz();
    const old = await lead(b, b.rep.userId), recent = await lead(b, b.rep.userId, "Ana Cruz");
    ok(await S.moveStage(b.rep, meta, { leadId: old, stage: "won", value: 897 }));
    ok(await S.moveStage(b.rep, meta, { leadId: recent, stage: "won", value: 120 }));
    await db("update sales.leads set closed_at = now() - interval '100 days' where id = $1", [old]);
    ok(await S.logActivity(b.rep, meta, { leadId: old, kind: "note", notes: "Sent the welcome pack" }));
    expect(ok(await S.dashboard(b.rep)).won).toEqual({ count: 1, valueCents: 12_000 });
    expect(ok(await S.roi(b.owner))).toMatchObject({ won30: 12_000, won90: 12_000 });
    expect(ok(await S.outcomeLedger(b.owner)).filter((r) => r.kind === "Deal won").map((r) => r.leadId)).toEqual([recent]);
  });

  it("clears the date when a deal is reopened and dates it afresh when it is won again", async () => {
    const b = await biz();
    const id = await lead(b, b.rep.userId);
    const closed = async () => (await db<{ closed_at: Date | null }>("select closed_at from sales.leads where id = $1", [id]))[0].closed_at;
    expect(await closed()).toBeNull();
    ok(await S.moveStage(b.rep, meta, { leadId: id, stage: "won", value: 5 }));
    await db("update sales.leads set closed_at = now() - interval '100 days' where id = $1", [id]);
    ok(await S.moveStage(b.rep, meta, { leadId: id, stage: "proposal" }));
    expect(await closed()).toBeNull();
    ok(await S.moveStage(b.rep, meta, { leadId: id, stage: "won" }));
    expect(Date.now() - +(await closed())!).toBeLessThan(60_000);
  });
});

describe("what counts as a booked meeting", () => {
  it("does not publish a booking when a meeting was a no-show and a follow-up is due", async () => {
    const b = await biz();
    const id = await lead(b, b.rep.userId);
    const m = (await db<{ id: string }>(`insert into sales.meetings(tenant_id, lead_id, owner_id, title, starts_at, ends_at, time_zone, demo)
      values ($1,$2,$3,'Intro', now() - interval '2 hours', now() - interval '1 hour', 'UTC', true) returning id`, [b.t, id, b.rep.userId]))[0].id;
    ok(await S.logMeetingOutcome(b.rep, meta, { meetingId: m, outcome: "no_show" }));
    expect(await events("meeting.booked", "leadId", id)).toHaveLength(0);
    expect(ok(await S.leadDetail(b.rep, id))!.lead.nextAt).not.toBeNull();
  });

  it("still publishes one when someone logs a meeting with its date", async () => {
    const b = await biz();
    const id = await lead(b, b.rep.userId);
    ok(await S.logActivity(b.rep, meta, { leadId: id, kind: "meeting", nextAt: new Date(Date.now() + 86_400_000).toISOString() }));
    expect(await events("meeting.booked", "leadId", id)).toHaveLength(1);
  });
});

describe("the pipeline summary behind both dashboards", () => {
  it("adds up every deal, however many there are, by stage and in money", async () => {
    const b = await biz();
    const one = await lead(b, b.rep.userId);
    ok(await S.moveStage(b.rep, meta, { leadId: one, stage: "proposal", value: 1000 }));
    // More than the 500 leads the lists load, so a total worked out from a list would be short.
    await db(`with c as (insert into sales.contacts(tenant_id, company_id, ref, name, title) select $1, company_id, 'bulk-' || g, 'Bulk ' || g, 'Buyer' from sales.leads l, generate_series(1, 520) g where l.id = $2 returning id, company_id)
      insert into sales.leads(tenant_id, contact_id, company_id, owner_id, stage, value_cents) select $1, id, company_id, $3, 'contacted', 100 from c`, [b.t, one, b.rep2.userId]);
    const won = await lead(b, b.rep2.userId);
    ok(await S.moveStage(b.rep2, meta, { leadId: won, stage: "won", value: 400 }));
    ok(await S.logActivity(b.rep, meta, { leadId: one, kind: "call", notes: "Rang" }));
    const s = ok(await S.pipelineSummary(b.owner));
    expect(s.open).toEqual({ count: 521, valueCents: 100_000 + 52_000 });
    expect(s.wonThisMonth).toEqual({ count: 1, valueCents: 40_000 });
    expect(s.callsThisMonth).toBe(1);
    expect(s.total).toBe(522);
    expect(s.stages.map((x) => [x.key, x.count, x.valueCents])).toEqual([["new", 0, 0], ["contacted", 520, 52_000], ["meeting", 0, 0], ["proposal", 1, 100_000], ["won", 1, 40_000], ["lost", 0, 0]]);
    expect(ok(await S.dashboard(b.owner)).open).toBe(521);
    expect(ok(await S.teamSales(b.owner)).team.find((r) => r.id === b.rep2.userId)).toMatchObject({ open: 520, openValueCents: 52_000, won: 1 });
  });

  it("counts every follow-up that is due, not only the eight it lists", async () => {
    const b = await biz();
    for (let i = 0; i < 9; i++) await lead(b, b.rep.userId, `Due ${i}`);
    await db("update sales.leads set next_at = now() - interval '1 hour' where tenant_id = $1", [b.t]);
    const d = ok(await S.dashboard(b.rep));
    expect(d.dueToday).toHaveLength(8);
    expect(d.due).toEqual({ total: 9, overdue: 9 });
  });

  it("shows a salesperson only their own numbers, nothing of another business, and refuses other roles", async () => {
    const b = await biz(), other = await biz();
    ok(await S.moveStage(b.rep, meta, { leadId: await lead(b, b.rep.userId), stage: "contacted", value: 10 }));
    ok(await S.moveStage(other.rep, meta, { leadId: await lead(other, other.rep.userId), stage: "contacted", value: 99 }));
    expect(ok(await S.pipelineSummary(b.rep)).open).toEqual({ count: 1, valueCents: 1000 });
    expect(ok(await S.pipelineSummary(b.rep2)).open).toEqual({ count: 0, valueCents: 0 });
    expect(ok(await S.pipelineSummary(b.owner)).open).toEqual({ count: 1, valueCents: 1000 });
    await expect(S.pipelineSummary(b.mkt)).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe("exporting the business's data", () => {
  it("holds every lead and revealed contact, and the calls and notes, and nothing from another business", async () => {
    const b = await biz(), other = await biz();
    const id = await lead(b, b.rep.userId, "Lee Park", "Acme");
    ok(await S.moveStage(b.rep, meta, { leadId: id, stage: "proposal", value: 1234.5 }));
    await S.markOptedOut(other.rep, meta, { leadId: await lead(other, other.rep.userId, "Asked To Stop") });
    const stop = await lead(b, b.rep.userId, "Zed Stop", "Zeta");
    ok(await S.markOptedOut(b.rep, meta, { leadId: stop }));
    ok(await S.logActivity(b.rep, meta, { leadId: id, kind: "call", callResult: "voicemail", notes: "Left a message" }));
    // Revealed but not a lead: theirs to keep. Only seen in a search: masked partner data they never bought, so left out.
    await db(`insert into sales.contacts(tenant_id, company_id, ref, name, title, phone, revealed_at)
      select $1, company_id, x.ref, x.name, 'CFO', x.phone, x.at from sales.leads, (values ('loose', '=HYPERLINK(1)', '+12125550123', now()), ('seen', 'Only Searched', null, null)) x(ref, name, phone, at) where id = $2`, [b.t, id]);
    await lead(other, other.rep.userId, "Someone Else");
    const r = await B.exportData(b.owner, meta, { typed: b.name });
    if (!r.ok) throw new Error(r.error);
    const files = r.data!.files as { filename: string; csv: string }[];
    expect(files.map((f) => f.filename)).toEqual(["business-data.csv", "business-activity.csv"]);
    const lines = files[0].csv.split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatch(/"Do not contact"$/);
    // Whoever loads this file elsewhere must see who may not be written to.
    expect(lines).toContainEqual(expect.stringMatching(/"Zed Stop".*"Lost","0\.00","Yes"$/));
    expect(lines).toContainEqual(expect.stringMatching(/^"Acme","Lee Park","[^"]+@acme-prospect\.com","","Lee Park · Acme","Proposal sent","1234\.50",""$/));
    expect(lines).toContainEqual(expect.stringContaining(`"Acme","'=HYPERLINK(1)","","'+12125550123","","",""`));
    expect(JSON.stringify(files)).not.toMatch(/Someone Else|Only Searched/);
    expect(files[1].csv).toMatch(/"Lee Park","Acme","Call","Left a voicemail","","Left a message"/);
  });
});
