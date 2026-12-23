/**
 * Forecast category, expected close date and speed-to-lead (finding IND-009, docs/industry/sales/RULES.md). Sales teams
 * forecast each open deal as pipeline, best case, commit or omitted with a close date, and answer inbound leads within
 * minutes; until now a lead had neither, and an ad lead could sit untouched with nothing on the dashboard saying so.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as S from "@/products/launch/sales";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser, seedPriceBook } from "../../../../tests/helpers/fixtures";

const meta = { ip: "203.0.113.7", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ok = <T>(r: S.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const day = (n: number) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

let t: string, owner: Actor, rep: Actor, rep2: Actor, mkt: Actor, people: string[];

beforeAll(async () => {
  await seedPriceBook();
  t = await makeTenant(`Forecast ${randomUUID().slice(0, 4)}`);
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, 100, 'seed', 'opening')", [t]);
  await db("insert into billing.accounts(tenant_id) values ($1)", [t]);
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  rep = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  rep2 = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  mkt = { userId: await makeUser(t, "marketing_lead"), tenantId: t, role: "marketing_lead" };
  const cos = ok(await S.searchCompanies(rep, { industry: "Dental clinics" }));
  people = [];
  for (const c of cos) { people.push(...ok(await S.companyDetail(rep, c.id))!.people.map((p) => p.id)); if (people.length >= 6) break; }
});

describe("forecast category and close date", () => {
  let leadId: string;
  beforeAll(async () => { leadId = ok(await S.createLead(rep, meta, { contactId: people[0] })).leadId; });

  it("lists the categories sales teams forecast with", () => {
    expect(S.FORECASTS).toEqual(["pipeline", "best_case", "commit", "omitted"]);
    expect(S.FORECAST_LABEL.best_case).toBe("Best case");
  });

  it("sets a forecast and close date on my own lead and notes it on the timeline", async () => {
    ok(await S.moveStage(rep, meta, { leadId, stage: "proposal", value: 3200 }));
    const r = await S.setForecast(rep, meta, { leadId, forecast: "commit", closeOn: day(10) });
    expect(r).toMatchObject({ ok: true });
    const d = ok(await S.leadDetail(rep, leadId))!;
    expect(d.lead).toMatchObject({ forecast: "commit", closeOn: day(10) });
    expect(d.activity[0]).toMatchObject({ kind: "note", notes: expect.stringContaining("Forecast: Commit") });
  });

  it("refuses a close date in the past, an unknown category and a closed lead", async () => {
    expect(await S.setForecast(rep, meta, { leadId, forecast: "commit", closeOn: day(-2) })).toEqual({ ok: false, error: "Pick today or a later date.", field: "closeOn" });
    expect((await S.setForecast(rep, meta, { leadId, forecast: "maybe" as never, closeOn: null })).ok).toBe(false);
    const won = ok(await S.createLead(rep, meta, { contactId: people[1] })).leadId;
    ok(await S.moveStage(rep, meta, { leadId: won, stage: "won", value: 100 }));
    expect(await S.setForecast(rep, meta, { leadId: won, forecast: "commit", closeOn: null })).toEqual({ ok: false, error: "This deal is closed, so it’s no longer forecast." });
  });

  it("keeps salespeople to their own leads and other departments out", async () => {
    expect(await S.setForecast(rep2, meta, { leadId, forecast: "omitted", closeOn: null })).toEqual({ ok: false, error: "That lead no longer exists." });
    await expect(S.setForecast(mkt, meta, { leadId, forecast: "omitted", closeOn: null })).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("adds up open deals by forecast category on the dashboard; a deal with no category counts as pipeline", async () => {
    const other = ok(await S.createLead(rep, meta, { contactId: people[2] })).leadId;
    ok(await S.moveStage(rep, meta, { leadId: other, stage: "meeting", value: 500 }));
    const f = ok(await S.dashboard(rep)).forecast;
    expect(f.commit).toEqual({ count: 1, valueCents: 320000 });
    expect(f.pipeline.count).toBeGreaterThanOrEqual(1);
    expect(f.pipeline.valueCents).toBeGreaterThanOrEqual(50000);
    expect(f.best_case).toEqual({ count: 0, valueCents: 0 });
  });
});

describe("speed to lead", () => {
  it("flags an inbound lead nobody has called, emailed or texted after five minutes", async () => {
    const fresh = ok(await S.createLead(rep, meta, { contactId: people[3], source: "ads" })).leadId;
    const old = ok(await S.createLead(rep, meta, { contactId: people[4], source: "ads" })).leadId;
    const outbound = ok(await S.createLead(rep, meta, { contactId: people[5], source: "search" })).leadId;
    await db("update sales.leads set created_at = now() - interval '12 minutes' where id = any($1)", [[old, outbound]]);
    const slow = ok(await S.dashboard(rep)).slowToLead;
    expect(slow.map((l) => l.id)).toEqual([old]);
    expect(slow[0].waitingMinutes).toBeGreaterThanOrEqual(12);
    expect(slow.map((l) => l.id)).not.toContain(fresh);
    // Any attempt counts as a first touch, even a voicemail: speed to lead measures how fast someone tried.
    ok(await S.logActivity(rep, meta, { leadId: old, kind: "call", callResult: "voicemail", notes: "" }));
    expect(ok(await S.dashboard(rep)).slowToLead).toEqual([]);
  });

  it("shows the owner every salesperson's slow leads, and a salesperson only their own", async () => {
    const mine = ok(await S.createLead(rep2, meta, { contactId: await spare(), source: "ads" })).leadId;
    await db("update sales.leads set created_at = now() - interval '9 minutes' where id = $1", [mine]);
    expect(ok(await S.dashboard(owner)).slowToLead.map((l) => l.id)).toContain(mine);
    expect(ok(await S.dashboard(rep)).slowToLead.map((l) => l.id)).not.toContain(mine);
    expect(ok(await S.dashboard(rep2)).slowToLead.map((l) => l.id)).toContain(mine);
  });
});

/** Another person from the search results who isn't a lead yet. */
async function spare(): Promise<string> {
  const cos = ok(await S.searchCompanies(rep, { industry: "Software" }));
  return ok(await S.companyDetail(rep, cos[0].id))!.people[0].id;
}
