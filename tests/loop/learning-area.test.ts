import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as Research from "@/products/prove/research";
import * as Sales from "@/products/launch/sales";
import * as Learning from "@/products/prove/learning";
import * as Ads from "@/products/launch/ads";
import { learningPage, ownerCard, consoleAccuracy, confidenceLine, LEARNING_LABEL, worsening } from "@/products/prove/learning/view";
import { recordManualSignal } from "@/products/prove/learning/manual";
import { setEngineForTests } from "@/products/prove/research/engine";
import { mockEngine } from "@/products/prove/research/adapters/mock";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { dispatchEvents } from "@/shared/events/consume";
import { publish } from "@/shared/events/outbox";
import { withPlatform, withSystem } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, acceptDisclaimer, makeTenant, makeUser, seedPriceBook } from "../helpers/fixtures";
import { runToComplete } from "../helpers/research";

/**
 * The Learning area: one page for marketing and the owner, an owner card and the console's accuracy per engine, plus the
 * manual signals form. Numbers come from the learning module (PR 32); these tests check what reaches each screen.
 */
const meta = { ip: "203.0.113.10", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ok = <T>(r: { ok: true; data: T } | { ok: false; error: string }): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const err = (r: { ok: boolean; error?: string }): string => { if (r.ok) throw new Error("expected a refusal"); return r.error!; };

const BASE = {
  brief: "We sell an AI receptionist that answers missed calls for dental clinics and books appointments straight into their calendar.",
  audience: { description: "Owners and office managers of independent dental clinics", industries: ["Dental clinics"], locations: ["Texas"], jobTitles: ["Owner", "Practice manager"], companySizes: ["11-50"] },
  inputs: { options: ["$99 a month", "$899 a year"], segments: ["Dental clinics 11–50 staff", "Dental clinics 1–10 staff"], personaCount: 10, rounds: 2 },
};
const NOTE = "Customer said it is too pricey for a clinic our size, call me back on 512 555 0142";

let t: string, o: string;
let owner: Actor, mlead: Actor, rep: Actor, otherLead: Actor, otherOwner: Actor, admin: Actor;
let clock: { t: number };
let panel: string, reaction: string, market: string, other: string;
let leadsA: string[] = [];

async function business(label: string) {
  const id = await makeTenant(`${label} ${randomUUID().slice(0, 4)}`);
  await db("insert into billing.accounts(tenant_id) values ($1)", [id]);
  await db("insert into billing.credit_ledger(tenant_id, delta, reason) values ($1, 5000, 'seed')", [id]);
  // Reaction runs at least 3 rounds: the enterprise plan allows 5.
  await db("update identity.tenants set plan_key = 'enterprise' where id = $1", [id]);
  return id;
}
async function drain() { for (let i = 0; i < 20; i++) { const r = await dispatchEvents(500); if (!r.applied && !r.failed) return; } }
/** Reaction and Market take their own inputs. */
const OWN_INPUTS: Record<string, unknown> = {
  reaction: { announcementType: "price_rise", rounds: 3, personaCount: 20, stakeholders: [{ kind: "customers", label: "Clinic owners" }, { kind: "media", label: "Dental press" }] },
  market: { product: { name: "Desk AI", category: "AI receptionist", sells: "b2b", price: { amount: 99, currency: "USD", period: "monthly" } },
    markets: [{ name: "Texas", kind: "state", countryCode: "US" }, { name: "Ontario", kind: "state", countryCode: "CA" }], personaCount: 20, horizonMonths: 12 },
};
async function completed(actor: Actor, modelType: string) {
  const input = OWN_INPUTS[modelType] ? { ...BASE, modelType, inputs: OWN_INPUTS[modelType] } : { ...BASE, modelType };
  const id = ok(await Research.createExperiment(actor, meta, input as never)).experimentId;
  await runToComplete(actor, meta, id, clock);
  await drain();
  return id;
}
/** Sends the buyer profile, approves the drafted list, and adds n research leads owned by `who`. */
async function soldFrom(experimentId: string, who: Actor, n: number) {
  ok(await Research.sendBuyerProfile(mlead.tenantId === who.tenantId ? mlead : otherLead, meta, experimentId));
  await drain();
  const lead = mlead.tenantId === who.tenantId ? mlead : otherLead;
  const l = ok(await Sales.pendingResearchLists(lead)).find((p) => p.experimentId === experimentId)!;
  ok(await Sales.approveResearchList(lead, meta, l.listId));
  await drain();
  const ids: string[] = [];
  await withPlatform(PLATFORM_ACTOR, async (q) => {
    for (let i = 0; i < n; i++) {
      const tag = randomUUID().slice(0, 8);
      const co = (await q.query<{ id: string }>("insert into sales.companies(tenant_id, ref, name, industry, city, staff, size_band) values ($1, $2, $3, 'Dental clinics', 'Austin, TX', 20, '11–50') returning id", [who.tenantId, "la-" + tag, "Clinic " + tag])).rows[0].id;
      const ct = (await q.query<{ id: string }>("insert into sales.contacts(tenant_id, company_id, ref, name, title) values ($1, $2, $3, $4, 'Owner') returning id", [who.tenantId, co, "lap-" + tag, "Person " + tag])).rows[0].id;
      ids.push((await q.query<{ id: string }>("insert into sales.leads(tenant_id, contact_id, company_id, owner_id, source, experiment_id) values ($1, $2, $3, $4, 'research', $5) returning id", [who.tenantId, ct, co, who.userId, experimentId])).rows[0].id);
    }
  });
  await withSystem(who.tenantId!, async (q) => { for (const leadId of ids) await publish(q, { type: "lead.created", payload: { leadId, source: "research" } }); });
  await drain();
  return ids;
}

beforeAll(async () => {
  await seedPriceBook();
  clock = { t: Date.now() };
  setEngineForTests(mockEngine({ now: () => clock.t, durationMs: 60_000 }));
  Research.setJobTimingForTests({ pollMs: 0, retryMs: 0 });
  t = await business("Learning Co");
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  mlead = { userId: await makeUser(t, "marketing_lead"), tenantId: t, role: "marketing_lead" };
  rep = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  o = await business("Other Learning Co");
  otherOwner = { userId: await makeUser(o, "owner"), tenantId: o, role: "owner" };
  otherLead = { userId: await makeUser(o, "marketing_lead"), tenantId: o, role: "marketing_lead" };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  await acceptDisclaimer(owner, mlead, otherOwner, otherLead);
  panel = await completed(mlead, "buyer_panel");
  reaction = await completed(mlead, "reaction");
  market = await completed(mlead, "market");
  other = await completed(otherLead, "buyer_panel");
  leadsA = await soldFrom(panel, rep, 8);
});
afterAll(() => { setEngineForTests(null); Research.setJobTimingForTests(null); });

describe("the Learning page", () => {
  it("lists this company's experiments with their loop stages and carries the label", async () => {
    const p = ok(await learningPage(mlead, {}));
    expect(p.label).toBe(LEARNING_LABEL);
    expect(LEARNING_LABEL).toBe("Prove and Launch updates your company's personas and evidence from real results. It doesn't retrain the underlying AI models.");
    expect(p.label).not.toMatch(/mirofish|tinytroupe|concordia|agentsociety/i);
    const ids = p.experiments.map((e) => e.experimentId);
    expect(ids).toEqual(expect.arrayContaining([panel, reaction, market]));
    expect(ids).not.toContain(other);
    const row = p.experiments.find((e) => e.experimentId === panel)!;
    expect(row.modelName).toBe("Buyer panel");
    expect(row.name.length).toBeGreaterThan(0);
    expect(row.stages.map((s) => s.key)).toEqual(["test", "buyers", "outreach", "results", "learned"]);
    expect(row.stages.find((s) => s.key === "test")!.state).toBe("has_data");
    expect(row.stages.find((s) => s.key === "buyers")!.state).toBe("has_data");
    expect(p.sources.map((s) => s.source)).toEqual(["calls", "emails", "replies", "deals", "ad_results", "manual"]);
  });

  it("an outcome tag on a call shows up in the right experiment's Learning view within one sync cycle", async () => {
    const before = ok(await learningPage(mlead, { experimentId: panel })).selected!;
    expect(before.insight.hidden).toBe(true);
    for (const leadId of leadsA.slice(0, 6)) ok(await Sales.logActivity(rep, meta, { leadId, kind: "call", outcome: "too_expensive", notes: NOTE }));
    // One run of the scheduled job.
    await dispatchEvents();
    const after = ok(await learningPage(mlead, { experimentId: panel })).selected!;
    expect(after.insight.hidden).toBe(false);
    expect(after.insight.headline).toMatch(/100% said too expensive/);
    expect(after.rows.find((r) => r.dimension === "top_objection")!.actual).toBe("Price");
    // Not in the other experiments of this company.
    const r = ok(await learningPage(mlead, { experimentId: reaction })).selected!;
    expect(r.insight.leadsTagged).toBe(0);
    const calls = ok(await learningPage(mlead, {})).sources.find((s) => s.source === "calls")!;
    expect(calls.count).toBeGreaterThanOrEqual(0);
  });

  it("marketing never sees an individual call, lead, rep or note", async () => {
    const page = JSON.stringify(ok(await learningPage(mlead, { experimentId: panel })));
    for (const id of [...leadsA, rep.userId]) expect(page).not.toContain(id);
    expect(page).not.toContain("512 555 0142");
    expect(page).not.toContain(NOTE);
    expect(page).not.toMatch(/Person [0-9a-f]{8}|Clinic [0-9a-f]{8}/);
  });

  it("another company never sees any of it", async () => {
    const theirs = ok(await learningPage(otherLead, {}));
    expect(theirs.experiments.map((e) => e.experimentId)).not.toContain(panel);
    expect(JSON.stringify(theirs)).not.toMatch(/too expensive/i);
    expect(err(await learningPage(otherLead, { experimentId: panel }))).toMatch(/doesn’t exist/);
    expect(ok(await learningPage(otherOwner, {})).changes).toEqual([]);
  });

  it("each prediction row has a plain label and what it rests on", async () => {
    const s = ok(await learningPage(mlead, { experimentId: panel })).selected!;
    expect(s.rows.map((r) => r.dimension)).toEqual(["top_objection", "best_segment", "winning_ad", "price_accepted", "best_market"]);
    const obj = s.rows[0];
    expect(obj.dimensionLabel).toBe("Top objection");
    expect(obj.labelText).toBe("Waiting for more results");
    expect(obj.basedOn).toMatch(/6 outcome tags/);
  });

  it("salespeople are refused on the server", async () => {
    await expect(learningPage(rep, {})).rejects.toBeInstanceOf(ForbiddenError);
    await expect(ownerCard(rep)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(recordManualSignal(rep, meta, { experimentId: reaction, dimension: "price_accepted", actual: "$79 a month", observation: "Most buyers took the monthly plan.", observedAt: "2026-11-30" })).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe("track record", () => {
  it("reads as 'Buyer panel: 7 of 10 past predictions matched'", () => {
    expect(confidenceLine("Buyer panel", 7, 10)).toBe("Buyer panel: 7 of 10 past predictions matched");
    expect(confidenceLine("Market simulation", 1, 1)).toBe("Market simulation: 1 of 1 past prediction matched");
    expect(confidenceLine("Social reaction", 0, 0)).toBe("Social reaction: no past predictions checked against real results yet");
  });
});

describe("manual signals", () => {
  const good = (experimentId: string, over: Record<string, unknown> = {}) => ({ experimentId, dimension: "price_accepted" as const, actual: "$99 a month",
    observation: "Most sign-ups after launch chose the monthly plan; nobody asked for the yearly one.", metric: "sign-ups", value: 42, observedAt: "2026-11-30", ...over });

  it("a marketing lead logs a post-launch observation for a Reaction experiment: stored, audited, published without the text", async () => {
    const id = ok(await recordManualSignal(mlead, meta, good(reaction))).id;
    const audit = await db<{ action: string; metadata: Record<string, unknown> }>("select action, metadata from platform.audit_log where tenant_id = $1 and target_id = $2", [t, id]);
    expect(audit.map((a) => a.action)).toContain("learning.manual_signal_recorded");
    expect(JSON.stringify(audit)).not.toContain("monthly plan");
    const ev = await db<{ payload: Record<string, unknown> }>("select payload from platform.events_outbox where tenant_id = $1 and type = 'learning.manual_signal_recorded' and payload->>'experimentId' = $2", [t, reaction]);
    expect(ev).toHaveLength(1);
    expect(ev[0].payload).toEqual({ experimentId: reaction, dimension: "price_accepted", metric: "sign-ups", value: 42, observedAt: "2026-11-30" });
    await dispatchEvents();
    const s = ok(await learningPage(mlead, { experimentId: reaction })).selected!;
    // A Reaction run tests an announcement, not a price, so there is no predicted price to score against.
    expect(s.rows.find((r) => r.dimension === "price_accepted")!.label).toBe("not_used");
    expect(s.manual.allowed).toBe(true);
    expect(s.manual.entries[0]).toMatchObject({ dimension: "price_accepted", actual: "$99 a month", value: 42 });
    expect(ok(await learningPage(mlead, {})).sources.find((x) => x.source === "manual")!.count).toBeGreaterThanOrEqual(1);
  });

  it("the accepted price for a Market experiment is scored against the price the run tested", async () => {
    ok(await recordManualSignal(mlead, meta, good(market, { actual: "USD 99 monthly" })));
    await dispatchEvents();
    const price = ok(await learningPage(mlead, { experimentId: market })).selected!.rows.find((r) => r.dimension === "price_accepted")!;
    expect(price).toMatchObject({ predicted: "USD 99 monthly", actual: "USD 99 monthly", label: "match" });
    expect(price.basedOn).toMatch(/1 manual entry/);
  });

  it("best market for a Market experiment matches the predicted best segment when they agree", async () => {
    const predicted = ok(await learningPage(mlead, { experimentId: market })).selected!.rows.find((r) => r.dimension === "best_market")!.predicted!;
    expect(predicted).toBeTruthy();
    ok(await recordManualSignal(owner, meta, good(market, { dimension: "best_market", actual: predicted, metric: undefined, value: undefined })));
    await dispatchEvents();
    expect(ok(await learningPage(mlead, { experimentId: market })).selected!.rows.find((r) => r.dimension === "best_market")!.label).toBe("match");
  });

  it("only Reaction and Market experiments take manual signals; bad input is explained", async () => {
    expect(err(await recordManualSignal(mlead, meta, good(panel)))).toMatch(/Reaction and Market/);
    expect(ok(await learningPage(mlead, { experimentId: panel })).selected!.manual.allowed).toBe(false);
    expect(err(await recordManualSignal(mlead, meta, good(reaction, { observation: "short" })))).toMatch(/at least 10/);
    expect(err(await recordManualSignal(mlead, meta, good(reaction, { observedAt: "2999-01-01" })))).toMatch(/future/);
    expect(err(await recordManualSignal(mlead, meta, good(reaction, { dimension: "top_objection" })))).toMatch(/price accepted or best market/i);
    expect(err(await recordManualSignal(mlead, meta, good(other)))).toMatch(/doesn’t exist/);
    expect(err(await recordManualSignal(otherLead, meta, good(reaction)))).toMatch(/doesn’t exist/);
  });

  it("is capped per business per hour", async () => {
    const { HOURLY_LIMIT } = await import("@/products/prove/learning/manual");
    const have = (await db<{ n: number }>("select count(*)::int n from learning.manual_signals where tenant_id = $1", [t]))[0].n;
    await db(`insert into learning.manual_signals(tenant_id, experiment_id, dimension, actual, observation, observed_at, recorded_by)
      select $1, $2, 'price_accepted', '$99 a month', 'Filler entry for the limit test', current_date, $3 from generate_series(1, $4)`, [t, reaction, mlead.userId, Math.max(0, HOURLY_LIMIT - have)]);
    expect(err(await recordManualSignal(mlead, meta, good(reaction)))).toMatch(/last hour/);
  });

  it("a salesperson can't read manual signals in the database", async () => {
    const { withTenant } = await import("@/shared/db/tenant");
    const rows = await withTenant({ tenantId: t, userId: rep.userId, role: "sales" }, async (q) => (await q.query("select * from learning.manual_signals")).rows);
    expect(rows).toEqual([]);
  });
});

describe("owner card", () => {
  it("shows experiments run, revenue influenced and the accuracy trend; marketing leads don't get it", async () => {
    const c = ok(await ownerCard(owner));
    expect(c.experimentsRun).toBeGreaterThanOrEqual(3);
    expect(typeof c.revenueInfluencedCents).toBe("number");
    expect(Array.isArray(c.trend)).toBe(true);
    expect(c.label).toBe(LEARNING_LABEL);
    await expect(ownerCard(mlead)).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe("super admin accuracy per engine", () => {
  it("is console-only and flags a version that is getting worse", async () => {
    const rows = await consoleAccuracy(admin);
    expect(Array.isArray(rows)).toBe(true);
    for (const r of rows) {
      expect(r.modelName).toBeTruthy();
      if (r.tenants < Learning.MIN_BUSINESSES) expect(r.matchRate).toBeNull();
    }
    expect(JSON.stringify(rows)).not.toContain(t);
    await expect(consoleAccuracy(owner)).rejects.toBeInstanceOf(ForbiddenError);
    expect(worsening([{ month: "2026-10", matchRate: 0.8 }, { month: "2026-11", matchRate: 0.6 }])).toBe(true);
    expect(worsening([{ month: "2026-10", matchRate: 0.8 }, { month: "2026-11", matchRate: 0.7 }])).toBe(false);
    expect(worsening([{ month: "2026-10", matchRate: null }, { month: "2026-11", matchRate: 0.1 }])).toBe(false);
  });
});

describe("ad by ad, predicted vs real (multimodal step 7)", () => {
  const AD = { ...BASE, modelType: "ad_test", inputs: { goal: "clicks", ads: [1, 2, 3].map((k) => ({ id: `ad-${k}`, name: `Ad ${k}`, format: "text", headline: `Never miss a patient call, take ${k}` })) } };
  let adExp: string;
  beforeAll(async () => {
    adExp = ok(await Research.createExperiment(mlead, meta, AD as never)).experimentId;
    await runToComplete(mlead, meta, adExp, clock);
    await drain();
  });

  it("lists every judged ad in predicted order, with no real results counted yet", async () => {
    const c = ok(await Learning.creativeOutcomes(mlead, adExp));
    expect(c.rows.map((r) => r.predictedRank)).toEqual([1, 2, 3]);
    expect(c.rows.map((r) => r.label).sort()).toEqual(["Ad 1", "Ad 2", "Ad 3"]);
    for (const r of c.rows) expect(r).toMatchObject({ format: "text", hasFile: false, impressions: 0, ctr: null, actualRank: null });
    expect(c.summary).toEqual({ counted: 0, winner: null, testPicked: null, expertPicked: null });
  });

  it("names the real winner once two ads have 1,000 impressions, and shows on the Learning page", async () => {
    const before = ok(await Learning.creativeOutcomes(mlead, adExp));
    const [first, second] = before.rows;
    const d1 = ok(await Ads.createDraftFromExperiment(mlead, meta, { experimentId: adExp, optionLabel: first.label }));
    const d2 = ok(await Ads.createDraftFromExperiment(mlead, meta, { experimentId: adExp, optionLabel: second.label }));
    await drain();
    await withSystem(t, async (q) => {
      await publish(q, { type: "ad.results_reported", payload: { campaignId: d1.draftId, experimentId: adExp, impressions: 1500, clicks: 15, conversions: 1, spendCents: 3000, periodEnd: new Date().toISOString() } });
      await publish(q, { type: "ad.results_reported", payload: { campaignId: d2.draftId, experimentId: adExp, impressions: 1500, clicks: 45, conversions: 3, spendCents: 3000, periodEnd: new Date().toISOString() } });
    });
    await drain();
    const c = ok(await Learning.creativeOutcomes(mlead, adExp));
    expect(c.summary).toMatchObject({ counted: 2, winner: second.label, testPicked: false });
    expect(c.rows.find((r) => r.label === second.label)).toMatchObject({ impressions: 1500, clicks: 45, ctr: 0.03, actualRank: 1 });
    const page = ok(await learningPage(mlead, { experimentId: adExp }));
    expect(page.selected!.creatives.summary.winner).toBe(second.label);
    expect(ok(await learningPage(mlead, { experimentId: panel })).selected!.creatives.rows).toEqual([]);
  });

  it("is refused to salespeople and can't see another business's test", async () => {
    await expect(Learning.creativeOutcomes(rep, adExp)).rejects.toBeInstanceOf(ForbiddenError);
    expect(err(await Learning.creativeOutcomes(otherLead, adExp))).toBe("That experiment doesn’t exist.");
    expect(err(await Learning.creativeOutcomes(mlead, "not-an-id"))).toBe("That experiment doesn’t exist.");
  });
});
