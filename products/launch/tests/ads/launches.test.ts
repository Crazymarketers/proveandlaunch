import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as Ads from "@/products/launch/ads";
import * as Learning from "@/products/prove/learning";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { dispatchEvents } from "@/shared/events/consume";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/**
 * Running ads (migration 0062): an approved ad draft is launched on the business's own ad account, gets a tracked link,
 * and its real results are reported (typed or pasted). Each report feeds learning through ad.results_reported.
 * Tenant isolation and permissions first, then the behaviour.
 */
const meta = { ip: "203.0.113.20", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ok = <T>(r: { ok: true; data: T } | { ok: false; error: string }): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const err = (r: { ok: boolean; error?: string }): string => { if (r.ok) throw new Error("expected a refusal"); return r.error!; };
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

let t: string, o: string;
let owner: Actor, lead: Actor, member: Actor, rep: Actor, otherLead: Actor, admin: Actor;

async function business(label: string) {
  const id = await makeTenant(`${label} ${randomUUID().slice(0, 4)}`);
  await db("insert into billing.accounts(tenant_id) values ($1)", [id]);
  return id;
}
/** An ad draft in the given state, as the approvals inbox would leave it. */
async function draft(tenantId: string, by: Actor, status: "approved" | "awaiting_approval" | "rejected" = "approved", experimentId = randomUUID()) {
  const [r] = await db<{ id: string }>(`insert into ads.campaign_drafts(tenant_id, experiment_id, option_label, headline, body, status, created_by)
    values ($1,$2,'$99 a month','Never miss a call again','Your AI receptionist books patients while you work.',$3,$4) returning id`, [tenantId, experimentId, status, by.userId]);
  return { draftId: r.id, experimentId };
}
async function drain() { for (let i = 0; i < 20; i++) { const r = await dispatchEvents(500); if (!r.applied && !r.failed) return; } }
const launchInput = (draftId: string, extra: Record<string, unknown> = {}) => ({ draftId, channel: "meta", landingUrl: "https://clinicbot.example.com/offer", dailyBudget: "40", startedOn: day(-10),
  countries: ["US"], category: "none", ...extra });

beforeAll(async () => {
  t = await business("Ads Co");
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  lead = { userId: await makeUser(t, "marketing_lead"), tenantId: t, role: "marketing_lead" };
  member = { userId: await makeUser(t, "marketing_member"), tenantId: t, role: "marketing_member" };
  rep = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  o = await business("Other Ads Co");
  otherLead = { userId: await makeUser(o, "marketing_lead"), tenantId: o, role: "marketing_lead" };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
});

describe("where the ad runs and what kind of ad it is (finding IND-016)", () => {
  it("needs the countries the ad runs in and its category", async () => {
    const { draftId } = await draft(t, lead);
    expect(await Ads.launchDraft(lead, meta, launchInput(draftId, { countries: [] }))).toMatchObject({ ok: false, field: "countries" });
    expect(await Ads.launchDraft(lead, meta, launchInput(draftId, { countries: ["XX1"] }))).toMatchObject({ ok: false, field: "countries" });
    expect(await Ads.launchDraft(lead, meta, launchInput(draftId, { category: "gambling" }))).toMatchObject({ ok: false, field: "category" });
  });

  it("a Nigerian ad needs its ARCON vetting approval number, which is kept and audited", async () => {
    const { draftId } = await draft(t, lead);
    expect(await Ads.launchDraft(lead, meta, launchInput(draftId, { countries: ["NG", "GH"] }))).toEqual({ ok: false, field: "arconRef",
      error: "Ads shown in Nigeria need ARCON vetting approval before they run. Enter the approval number." });
    const { launchId } = ok(await Ads.launchDraft(lead, meta, launchInput(draftId, { countries: ["NG", "GH"], arconRef: "ASP/2026/1234" })));
    const [row] = await db<{ countries: string[]; category: string; arcon_ref: string }>("select countries, category, arcon_ref from ads.launches where id = $1", [launchId]);
    expect(row).toEqual({ countries: ["NG", "GH"], category: "none", arcon_ref: "ASP/2026/1234" });
    const [a] = await db<{ metadata: Record<string, unknown> }>("select metadata from platform.audit_log where action = 'ad.launched' and target_id = $1", [launchId]);
    expect(a.metadata).toMatchObject({ countries: ["NG", "GH"], category: "none", arconRef: "ASP/2026/1234" });
  });

  it("refuses a political or social-issue ad in the EU, where the big ad platforms no longer run them", async () => {
    const { draftId } = await draft(t, lead);
    expect(await Ads.launchDraft(lead, meta, launchInput(draftId, { countries: ["US", "DE"], category: "politics" }))).toMatchObject({ ok: false, field: "countries",
      error: expect.stringMatching(/political or social-issue ads in the EU/) });
    expect((await Ads.launchDraft(lead, meta, launchInput(draftId, { countries: ["US"], category: "politics" }))).ok).toBe(true);
  });

  it("tells the person what a special category means for targeting", () => {
    expect(Ads.CATEGORY_NOTE.employment).toMatch(/age|postcode|lookalike/i);
    expect(Ads.CATEGORY_NOTE.none).toBe("");
  });
});

describe("isolation and permissions", () => {
  it("another business can't see, stop or report on a launch", async () => {
    const { draftId } = await draft(t, lead);
    const { launchId } = ok(await Ads.launchDraft(lead, meta, launchInput(draftId)));
    expect(ok(await Ads.launches(otherLead)).find((l) => l.id === launchId)).toBeUndefined();
    expect(err(await Ads.reportResults(otherLead, meta, { launchId, periodStart: day(-9), periodEnd: day(-8), impressions: 10, clicks: 1, conversions: 0, spend: "1" }))).toMatch(/doesn’t exist/);
    expect(err(await Ads.stopLaunch(otherLead, meta, launchId))).toMatch(/doesn’t exist/);
    expect(err(await Ads.launchDraft(otherLead, meta, launchInput(draftId, { channel: "google" })))).toMatch(/doesn’t exist/);
  });

  it("salespeople are refused by the server and by the database", async () => {
    const { draftId } = await draft(t, lead);
    await expect(Ads.launchDraft(rep, meta, launchInput(draftId))).rejects.toBeInstanceOf(ForbiddenError);
    await expect(Ads.launches(rep)).rejects.toBeInstanceOf(ForbiddenError);
    const seen = await withTenant({ tenantId: t, userId: rep.userId, role: "sales" }, async (q) => (await q.query("select count(*)::int n from ads.launches")).rows[0].n);
    expect(seen).toBe(0);
  });

  it("a marketing member reports results but can't launch or stop an ad", async () => {
    const { draftId } = await draft(t, lead);
    await expect(Ads.launchDraft(member, meta, launchInput(draftId))).rejects.toBeInstanceOf(ForbiddenError);
    const { launchId } = ok(await Ads.launchDraft(owner, meta, launchInput(draftId)));
    await expect(Ads.stopLaunch(member, meta, launchId)).rejects.toBeInstanceOf(ForbiddenError);
    ok(await Ads.reportResults(member, meta, { launchId, periodStart: day(-9), periodEnd: day(-8), impressions: 500, clicks: 12, conversions: 1, spend: "35.50" }));
  });

  it("platform staff can't launch or report for a business", async () => {
    await expect(Ads.launches(admin)).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe("launching", () => {
  it("only an approved draft can be launched, once per channel", async () => {
    const waiting = await draft(t, lead, "awaiting_approval");
    expect(err(await Ads.launchDraft(lead, meta, launchInput(waiting.draftId)))).toMatch(/approved/);
    const rejected = await draft(t, lead, "rejected");
    expect(err(await Ads.launchDraft(lead, meta, launchInput(rejected.draftId)))).toMatch(/approved/);
    const { draftId } = await draft(t, lead);
    ok(await Ads.launchDraft(lead, meta, launchInput(draftId)));
    expect(err(await Ads.launchDraft(lead, meta, launchInput(draftId)))).toMatch(/already/);
    ok(await Ads.launchDraft(lead, meta, launchInput(draftId, { channel: "google" })));
  });

  it("builds a tracked link that keeps the page's own parameters", async () => {
    const { draftId } = await draft(t, lead);
    const r = ok(await Ads.launchDraft(lead, meta, launchInput(draftId, { landingUrl: "https://clinicbot.example.com/offer?ref=x", channel: "google" })));
    const u = new URL(r.trackedUrl);
    expect(u.searchParams.get("ref")).toBe("x");
    expect(u.searchParams.get("utm_source")).toBe("google");
    expect(u.searchParams.get("utm_medium")).toBe("cpc");
    expect(u.searchParams.get("utm_campaign")).toBe("never-miss-a-call-again");
    expect(u.searchParams.get("utm_content")).toBe(draftId.slice(0, 8));
    expect(u.searchParams.get("utm_id")).toBe(draftId);
    // Google Analytics files "facebook", not "meta", under Paid Social (docs/industry/marketing/RULES.md).
    expect(new URL(Ads.trackedUrl("https://clinicbot.example.com/", "meta", "Hi", draftId)).searchParams.get("utm_source")).toBe("facebook");
  });

  it("refuses unsafe or unclear landing pages and dates", async () => {
    const { draftId } = await draft(t, lead);
    for (const landingUrl of ["http://clinicbot.example.com", "https://user:pw@clinicbot.example.com", "javascript:alert(1)", "https://localhost/x", "https://10.0.0.1/x"])
      expect(Ads.isSafeLandingUrl(landingUrl), landingUrl).toBe(false);
    expect(err(await Ads.launchDraft(lead, meta, launchInput(draftId, { landingUrl: "http://clinicbot.example.com/offer" })))).toMatch(/https/);
    expect(err(await Ads.launchDraft(lead, meta, launchInput(draftId, { startedOn: day(3) })))).toMatch(/future/);
    expect(err(await Ads.launchDraft(lead, meta, launchInput(draftId, { channel: "carrier pigeon" })))).toMatch(/where/i);
    expect(err(await Ads.launchDraft(lead, meta, launchInput(draftId, { dailyBudget: "-4" })))).toMatch(/budget/i);
  });

  it("is audited in the same transaction", async () => {
    const { draftId } = await draft(t, lead);
    const { launchId } = ok(await Ads.launchDraft(lead, meta, launchInput(draftId)));
    const rows = await db("select action from platform.audit_log where target_id = $1", [launchId]);
    expect(rows.map((r) => r.action)).toContain("ad.launched");
  });
});

describe("reporting results", () => {
  it("checks the numbers and the period", async () => {
    const { draftId } = await draft(t, lead);
    const { launchId } = ok(await Ads.launchDraft(lead, meta, launchInput(draftId)));
    const base = { launchId, periodStart: day(-9), periodEnd: day(-8), impressions: 100, clicks: 5, conversions: 1, spend: "10" };
    expect(err(await Ads.reportResults(lead, meta, { ...base, clicks: 101 }))).toMatch(/clicks/i);
    expect(err(await Ads.reportResults(lead, meta, { ...base, periodStart: day(-20), periodEnd: day(-19) }))).toMatch(/before/i);
    expect(err(await Ads.reportResults(lead, meta, { ...base, periodEnd: day(2) }))).toMatch(/future/i);
    expect(err(await Ads.reportResults(lead, meta, { ...base, periodStart: day(-7), periodEnd: day(-8) }))).toMatch(/after/i);
    expect(err(await Ads.reportResults(lead, meta, { ...base, spend: "ten" }))).toMatch(/spend/i);
    ok(await Ads.reportResults(lead, meta, base));
    expect(err(await Ads.reportResults(lead, meta, { ...base, periodStart: day(-8), periodEnd: day(-6) }))).toMatch(/already/i);
  });

  it("adds up totals, click rate and cost per conversion", async () => {
    const { draftId } = await draft(t, lead);
    const { launchId } = ok(await Ads.launchDraft(lead, meta, launchInput(draftId)));
    ok(await Ads.reportResults(lead, meta, { launchId, periodStart: day(-9), periodEnd: day(-8), impressions: 1000, clicks: 30, conversions: 2, spend: "50" }));
    ok(await Ads.reportResults(lead, meta, { launchId, periodStart: day(-7), periodEnd: day(-6), impressions: 1000, clicks: 10, conversions: 2, spend: "30.00" }));
    const l = ok(await Ads.launches(lead)).find((x) => x.id === launchId)!;
    expect(l.totals).toEqual({ impressions: 2000, clicks: 40, conversions: 4, spendCents: 8000 });
    expect(l.ctr).toBeCloseTo(0.02);
    expect(l.costPerConversionCents).toBe(2000);
    expect(l.results).toHaveLength(2);
  });

  it("takes rows pasted from an ad platform's export, all or nothing", async () => {
    const { draftId } = await draft(t, lead);
    const { launchId } = ok(await Ads.launchDraft(lead, meta, launchInput(draftId)));
    const bad = `Start,End,Impressions,Clicks,Conversions,Spend\n${day(-9)},${day(-9)},1000,20,1,$12.50\n${day(-8)},${day(-8)},abc,1,0,3`;
    expect(err(await Ads.reportPasted(lead, meta, { launchId, text: bad }))).toMatch(/row 2/i);
    expect(ok(await Ads.launches(lead)).find((x) => x.id === launchId)!.results).toHaveLength(0);
    const good = `Start,End,Impressions,Clicks,Conversions,Spend\n${day(-9)},${day(-9)},"1,000",20,1,$12.50\n${day(-8)}\t${day(-8)}\t800\t16\t0\t9`;
    expect(ok(await Ads.reportPasted(lead, meta, { launchId, text: good })).rows).toBe(2);
    expect(ok(await Ads.launches(lead)).find((x) => x.id === launchId)!.totals.impressions).toBe(1800);
  });

  it("feeds learning: the ad that really won is compared with the prediction", async () => {
    const experimentId = randomUUID();
    const a = await draft(t, lead, "approved", experimentId);
    const b = await draft(t, lead, "approved", experimentId);
    // Learning knows about each draft from ad.draft_created (the ads module publishes it when the draft is made).
    await withTenant({ tenantId: t, userId: lead.userId, role: "marketing_lead" }, async (q) => {
      const { publish } = await import("@/shared/events/outbox");
      for (const d of [a, b]) await publish(q, { type: "ad.draft_created", payload: { draftId: d.draftId, experimentId, optionLabel: d === a ? "A" : "B", submittedBy: lead.userId } });
    });
    const la = ok(await Ads.launchDraft(lead, meta, launchInput(a.draftId)));
    const lb = ok(await Ads.launchDraft(lead, meta, launchInput(b.draftId)));
    ok(await Ads.reportResults(lead, meta, { launchId: la.launchId, periodStart: day(-9), periodEnd: day(-2), impressions: 2000, clicks: 60, conversions: 4, spend: "50" }));
    ok(await Ads.reportResults(lead, meta, { launchId: lb.launchId, periodStart: day(-9), periodEnd: day(-2), impressions: 2000, clicks: 20, conversions: 1, spend: "50" }));
    await drain();
    const results = await db<{ campaign_id: string; impressions: number }>("select campaign_id, impressions from learning.ad_results where experiment_id = $1", [experimentId]);
    expect(results.map((r) => r.campaign_id).sort()).toEqual([a.draftId, b.draftId].sort());
    expect(ok(await Learning.signalSources(lead)).find((x) => x.source === "ad_results")!.count).toBeGreaterThanOrEqual(2);
    // The owner's research overview counts the ad spend and conversions next to research spend.
    const s = ok(await Learning.ownerSummary(owner));
    expect(s.adSpendCents).toBeGreaterThanOrEqual(10000);
    expect(s.adConversions).toBeGreaterThanOrEqual(5);
  });

  it("can't report on a stopped ad after the day it stopped", async () => {
    const { draftId } = await draft(t, lead);
    const { launchId } = ok(await Ads.launchDraft(lead, meta, launchInput(draftId)));
    ok(await Ads.stopLaunch(lead, meta, launchId, day(-5)));
    expect(err(await Ads.reportResults(lead, meta, { launchId, periodStart: day(-4), periodEnd: day(-3), impressions: 10, clicks: 0, conversions: 0, spend: "0" }))).toMatch(/stopped/i);
    ok(await Ads.reportResults(lead, meta, { launchId, periodStart: day(-6), periodEnd: day(-5), impressions: 10, clicks: 0, conversions: 0, spend: "0" }));
    expect(err(await Ads.stopLaunch(lead, meta, launchId))).toMatch(/already/i);
  });
});
