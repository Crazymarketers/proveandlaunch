import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import * as Research from "@/products/prove/research";
import { setEngineForTests } from "@/products/prove/research/engine";
import { mockEngine } from "@/products/prove/research/adapters/mock";
import { setEvidenceSourcesForTests, factsAsEvidence, marketQuery, type EvidenceSource } from "@/products/prove/research/evidence";
import { checkTranscript, traceClaims } from "@/products/prove/research/protocol";
import { compare } from "@/products/prove/research/validation";
import { setResearchSettings } from "@/platform/admin/commands";
import { DEFAULT_RESEARCH_SETTINGS } from "@/platform/admin/research-settings";
import type { ResearchEngine } from "@/products/prove/research/contract";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { publish } from "@/shared/events/outbox";
import { dispatchEvents } from "@/shared/events/consume";
import * as Marketing from "@/products/launch/marketing";
import { PLATFORM_ACTOR, acceptDisclaimer, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/**
 * The shared research layer: evidence, personas, focus group approval, the run protocol, claim tracing, cost control,
 * calibration, cross-model validation, Learning feedback and tenant isolation. No network, no LLM, no spend.
 */
const meta = { ip: "203.0.113.9", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ok = <T>(r: Research.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const err = <T>(r: Research.Result<T>): string => { if (r.ok) throw new Error("expected a refusal"); return r.error; };

const INPUT = {
  modelType: "buyer_panel" as const,
  brief: "We sell an AI receptionist that answers missed calls for dental clinics and books appointments straight into their calendar.",
  audience: { description: "Owners and office managers of independent dental clinics", industries: ["Dental clinics"], locations: ["Texas"], jobTitles: ["Practice owner", "Office manager"] },
  inputs: { options: ["$99 a month", "$899 a year"], personaCount: 10, rounds: 2 },
  competitors: ["https://www.rival-receptionist.example/pricing"],
};

/** A fake evidence source: one market report, one paper, a bad link, a duplicate, and a source that fails. */
const SOURCES: EvidenceSource[] = [
  { key: "market", gather: async () => [
    { source: "market", kind: "web", title: "Dental practice market report 2026", url: "https://market.example/dental", snippet: "Clinics lose 1 in 4 calls", publishedAt: "2026-10-01" },
    { source: "market", kind: "web", title: "Same report again", url: "https://market.example/dental", snippet: "", publishedAt: null },
    { source: "market", kind: "web", title: "Sneaky", url: "javascript:alert(1)", snippet: "", publishedAt: null },
  ] },
  { key: "academic", gather: async () => [{ source: "academic", kind: "document", title: "Missed calls and patient churn", url: "https://papers.example/1", snippet: "A study", publishedAt: "2025-03-14" }] },
  { key: "broken", gather: async () => { throw new Error("upstream down"); } },
  { key: "business_data", gather: async () => factsAsEvidence({ leads: 30, won: 8, lost: 12, wonBy: { industry: [{ label: "Dental", n: 6 }], sizeBand: [{ label: "11–50", n: 5 }], title: [] },
    lostBy: { industry: [], sizeBand: [], title: [] }, outcomes: [{ label: "too_expensive", n: 9 }, { label: "not_now", n: 4 }], lostReasons: [{ label: "went with cheaper option", n: 3 }] }) },
];

let t: string, o: string, owner: Actor, cmo: Actor, rep: Actor, otherOwner: Actor, admin: Actor;
let clock: { t: number };
let plans: Research.RunPlan[];
let engine: ResearchEngine;

const mine: string[] = [];
async function business(label: string, credits = 100_000) {
  const id = await makeTenant(`${label} ${randomUUID().slice(0, 4)}`);
  mine.push(id);
  await db("insert into billing.accounts(tenant_id) values ($1)", [id]);
  if (credits) await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, $2, 'Test credits', 'opening')", [id, credits]);
  return id;
}
/** Three lost deals with "too expensive" call outcomes, with names and contact details research must never see. */
async function seedSales(biz: string, ownerId: string) {
  for (let i = 0; i < 3; i++) {
    const co = (await db<{ id: string }>("insert into sales.companies(tenant_id, ref, name, industry, size_band) values ($1,$2,$3,'Dental','11–50') returning id", [biz, `c${i}`, `Secret Clinic ${i}`]))[0].id;
    const ct = (await db<{ id: string }>("insert into sales.contacts(tenant_id, company_id, ref, name, title, email) values ($1,$2,$3,$4,'Practice owner',$5) returning id", [biz, co, `p${i}`, `Jane Secret ${i}`, `jane${i}@secret.example`]))[0].id;
    const lead = (await db<{ id: string }>("insert into sales.leads(tenant_id, contact_id, company_id, owner_id, stage, lost_reason) values ($1,$2,$3,$4,'lost','Too expensive, call 555 123 4567') returning id", [biz, ct, co, ownerId]))[0].id;
    await db("insert into sales.activities(tenant_id, lead_id, user_id, kind, outcome, notes) values ($1,$2,$3,'call','too_expensive','Spoke to Jane Secret')", [biz, lead, ownerId]);
  }
}
const balance = async (tenantId: string) => (await db<{ b: number }>("select coalesce(sum(delta),0)::int b from billing.credit_ledger where tenant_id = $1", [tenantId]))[0].b;
async function created(actor: Actor = owner, input: Record<string, unknown> = INPUT) { return ok(await Research.createExperiment(actor, meta, input as never)).experimentId; }
async function jobs() {
  for (let i = 0; i < 10; i++) { const r = await Research.runResearchJobs(20); if (!r.done && !r.failed) return; clock.t += 60_000; }
}
async function prepared(actor: Actor = owner, input: Record<string, unknown> = INPUT) {
  const id = await created(actor, input);
  ok(await Research.prepare(actor, meta, id));
  await jobs();
  return id;
}
async function approved(actor: Actor = owner, input: Record<string, unknown> = INPUT) {
  const id = await prepared(actor, input);
  ok(await Research.approveFocusGroup(actor, meta, id));
  return id;
}
async function runToEnd(actor: Actor, id: string) {
  const est = ok(await Research.estimateCost(actor, id));
  ok(await Research.run(actor, meta, id, { acceptedEstimateId: est.estimateId }));
  await jobs();
  clock.t += 300_000;
  await jobs();
  return est;
}

beforeAll(async () => {
  t = await business("Layer Co");
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  cmo = { userId: await makeUser(t, "marketing_lead"), tenantId: t, role: "marketing_lead" };
  rep = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  o = await business("Other Co");
  otherOwner = { userId: await makeUser(o, "owner"), tenantId: o, role: "owner" };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  await acceptDisclaimer(owner, cmo, otherOwner);
});
beforeEach(async () => {
  clock = { t: Date.now() };
  plans = [];
  const base = mockEngine({ now: () => clock.t });
  engine = { ...base, createExperiment: async (p) => { plans.push(structuredClone(p)); return base.createExperiment(p); } };
  setEngineForTests(engine);
  setEvidenceSourcesForTests(SOURCES);
  Research.setJobTimingForTests({ pollMs: 0, retryMs: 0 });
  Research.setJobTenantsForTests(mine);
  // Only this file's businesses: other research test files run at the same time against the same database.
  await db("update research.experiments set status = 'cancelled' where status not in ('draft','preparing','awaiting_approval','complete','failed','cancelled') and tenant_id = any($1::uuid[])", [mine]);
  await db("update research.jobs set status = 'done' where status = 'queued' and tenant_id = any($1::uuid[])", [mine]);
});
afterEach(() => { setEngineForTests(null); setEvidenceSourcesForTests(null); Research.setJobTimingForTests(null); Research.setJobTenantsForTests(null); });

describe("1. evidence before each run", () => {
  it("stores each source with its link and dates, numbered E1, E2..., skipping bad links, repeats and failing sources", async () => {
    const id = await prepared();
    const ev = ok(await Research.evidenceFor(owner, id));
    expect(ev.map((e) => e.ref)).toEqual(ev.map((_, i) => `E${i + 1}`));
    expect(ev.find((e) => e.url === "https://market.example/dental")).toMatchObject({ title: "Dental practice market report 2026", publishedAt: "2026-10-01", kind: "web" });
    expect(ev.find((e) => e.url === "https://papers.example/1")).toMatchObject({ kind: "document", publishedAt: "2025-03-14" });
    expect(ev.every((e) => !!e.retrievedAt)).toBe(true);
    expect(ev.filter((e) => e.url === "https://market.example/dental")).toHaveLength(1);
    expect(JSON.stringify(ev)).not.toMatch(/javascript:/);
    expect(ev.filter((e) => e.kind === "business_data").map((e) => e.title)).toEqual(expect.arrayContaining(["Your sales history (last 12 months)", "Your call and email outcomes"]));
    expect(ok(await Research.getStatus(owner, id)).status).toBe("awaiting_approval");
  });

  it("search queries are built from the audience and a few brief words, never the whole brief", () => {
    const q = marketQuery({ brief: INPUT.brief + " Our secret launch date is March.", audience: { ...INPUT.audience, companySizes: [] } as never });
    expect(q.length).toBeLessThanOrEqual(120);
    expect(q).toMatch(/Dental clinics/);
    expect(q).not.toMatch(/secret|March/);
  });

  it("reads the business's own sales history as anonymised counts: no names, emails or companies", async () => {
    setEvidenceSourcesForTests(null);
    const biz = await business("History Co");
    const bizOwner: Actor = { userId: await makeUser(biz, "owner"), tenantId: biz, role: "owner" };
    await acceptDisclaimer(bizOwner);
    await seedSales(biz, bizOwner.userId);
    const id = await prepared(bizOwner);
    const ev = ok(await Research.evidenceFor(bizOwner, id));
    const text = JSON.stringify(ev);
    expect(text).toMatch(/3 leads worked/);
    expect(text).toMatch(/too expensive/i);
    expect(text).not.toMatch(/Secret|jane|555 123/); // the seeded phone, not any "555": random ids can contain it
    const personas = ok(await Research.focusGroupFor(bizOwner, id)).personas;
    expect(JSON.stringify(personas)).not.toMatch(/Secret|jane|555 123/); // the seeded phone, not any "555": random ids can contain it
  });
});

describe("2. evidence-backed personas, stored per business and reused", () => {
  it("drafts personas with role, demographics, income, needs, habits, objections and the evidence behind them", async () => {
    const biz = await business("Persona Co");
    const bizOwner: Actor = { userId: await makeUser(biz, "owner"), tenantId: biz, role: "owner" };
    await acceptDisclaimer(bizOwner);
    await seedSales(biz, bizOwner.userId);
    const id = await prepared(bizOwner);
    const g = ok(await Research.focusGroupFor(bizOwner, id));
    expect(g.status).toBe("proposed");
    expect(g.personas).toHaveLength(10);
    // The audience's job titles become who pays and who uses it; the brief adds who can block it and who is likely to say no.
    const names = g.groups.map((x) => x.name);
    expect(names).toEqual(expect.arrayContaining(["Practice owner", "Office manager"]));
    expect(g.groups.length).toBeGreaterThan(2);
    expect(g.groups.reduce((s, x) => s + x.count, 0)).toBe(10);
    const p = g.personas[0];
    expect(p).toMatchObject({ role: expect.any(String), income: expect.any(String), origin: "built" });
    expect(p.demographics).toMatchObject({ ageBand: expect.any(String), location: "Texas", industry: "Dental clinics" });
    expect(p.needs.length).toBeGreaterThan(0);
    expect(p.habits.length).toBeGreaterThan(0);
    // Objections come from the business's own outcome tags, with that evidence attached.
    expect(p.objections).toContain("Price feels high for what it does");
    expect(p.evidence.map((e) => e.title)).toEqual(expect.arrayContaining(["Your call and email outcomes"]));
    expect(p.evidence.some((e) => e.url?.startsWith("https://"))).toBe(true);
  });

  it("reuses the business's library personas for the same segment instead of drafting duplicates", async () => {
    const biz = await business("Reuse Co");
    const bizOwner: Actor = { userId: await makeUser(biz, "owner"), tenantId: biz, role: "owner" };
    await acceptDisclaimer(bizOwner);
    const a = ok(await Research.focusGroupFor(bizOwner, await prepared(bizOwner))).personas.map((p) => p.id);
    const b = ok(await Research.focusGroupFor(bizOwner, await prepared(bizOwner))).personas.map((p) => p.id);
    expect(new Set(b)).toEqual(new Set(a));
    expect(ok(await Research.listPersonas(bizOwner))).toHaveLength(10);
  });
});

describe("3. focus group approval: nothing runs without it", () => {
  it("refuses to run before the focus group is approved", async () => {
    const id = await prepared();
    expect(err(await Research.run(owner, meta, id, { acceptedEstimateId: "x" }))).toMatch(/approved/);
    expect(err(await Research.estimateCost(owner, id))).toMatch(/Approve the focus group/);
    expect(plans).toEqual([]);
  });

  it("the approver can edit, remove and add personas, and change the mix, before approving", async () => {
    const id = await prepared();
    const g = ok(await Research.focusGroupFor(owner, id));
    const [first, second] = g.personas;
    ok(await Research.updatePersona(owner, meta, first.id, { label: "Dr. Owner, Austin", objections: ["Worried about patient privacy"] }));
    ok(await Research.removeFromFocusGroup(owner, meta, id, second.id));
    const added = ok(await Research.addPersona(owner, meta, id, { persona: { segment: "Group practices", label: "Regional ops lead", role: "Operations lead",
      demographics: { ageBand: "35–50", location: "Dallas", companySize: "51–200", industry: "Dental clinics" }, income: "$90k–$130k a year",
      needs: ["One system for every site"], habits: ["Runs a pilot first"], objections: ["Rollout across sites"] } })).personaId;
    ok(await Research.moveToGroup(owner, meta, id, first.id, "Group practices"));
    const after = ok(await Research.focusGroupFor(owner, id));
    expect(after.personas.map((p) => p.id)).not.toContain(second.id);
    expect(after.personas.find((p) => p.id === first.id)).toMatchObject({ label: "Dr. Owner, Austin", origin: "edited", groupName: "Group practices" });
    expect(after.personas.find((p) => p.id === added)).toMatchObject({ origin: "added", evidence: [expect.objectContaining({ kind: "added_by_person" })] });
    expect(after.groups.find((x) => x.name === "Group practices")?.count).toBe(2);
    ok(await Research.approveFocusGroup(owner, meta, id));
    const audits = await db<{ action: string }>("select action from platform.audit_log where target_id in ($1, $2) order by id", [id, first.id]);
    expect(audits.map((a) => a.action)).toEqual(expect.arrayContaining(["research.persona_edited", "research.focus_group_changed", "research.focus_group_approved"]));
  });

  it("a change after approval sends the group back for approval and makes the old estimate stale", async () => {
    const id = await approved();
    const est = ok(await Research.estimateCost(owner, id));
    const g = ok(await Research.focusGroupFor(owner, id));
    ok(await Research.removeFromFocusGroup(owner, meta, id, g.personas[0].id));
    expect(ok(await Research.focusGroupFor(owner, id)).status).toBe("proposed");
    expect(err(await Research.run(owner, meta, id, { acceptedEstimateId: est.estimateId }))).toMatch(/approved/);
  });

  it("refuses a focus group the model or the plan can't take", async () => {
    const id = await prepared(owner, { ...INPUT, inputs: { ...INPUT.inputs, personaCount: 5 } });
    const g = ok(await Research.focusGroupFor(owner, id));
    ok(await Research.removeFromFocusGroup(owner, meta, id, g.personas[0].id));
    expect(err(await Research.approveFocusGroup(owner, meta, id))).toMatch(/at least 5 personas/);
    // A starter plan caps the group at 20, whatever was asked for.
    const small = await business("Starter Co");
    await db("update identity.tenants set plan_key = 'starter' where id = $1", [small]);
    const smallOwner: Actor = { userId: await makeUser(small, "owner"), tenantId: small, role: "owner" };
    await acceptDisclaimer(smallOwner);
    const big = await prepared(smallOwner, { ...INPUT, inputs: { ...INPUT.inputs, personaCount: 40 } });
    expect(ok(await Research.focusGroupFor(smallOwner, big)).personas).toHaveLength(20);
    expect(ok(await Research.focusGroupFor(smallOwner, big)).limits.planMax).toBe(20);
  });

  it("the engine gets the approved snapshot, with persona keys only, whatever is edited in the library later", async () => {
    const id = await approved();
    const g = ok(await Research.focusGroupFor(owner, id));
    const est = ok(await Research.estimateCost(owner, id));
    ok(await Research.run(owner, meta, id, { acceptedEstimateId: est.estimateId }));
    ok(await Research.updatePersona(owner, meta, g.personas[0].id, { label: "Changed after the run started" }));
    await jobs();
    expect(plans).toHaveLength(1);
    const plan = plans[0];
    expect(plan.focusGroup.personas.map((p) => p.key)).toEqual(g.personas.map((_, i) => `P${String(i + 1).padStart(2, "0")}`));
    expect(plan.focusGroup.personas[0].label).toBe(g.personas[0].label);
    expect(JSON.stringify(plan)).not.toContain(g.personas[0].id);
    expect(plan.evidence.every((e) => !("url" in e))).toBe(true);
    expect(plan.focusGroup.personas.some((p) => p.evidenceRefs.length > 0)).toBe(true);
    expect(plan.protocol.stages).toEqual(Research.PROTOCOL);
    const stored = (await db<{ estimate: { tokens: number } }>("select estimate from research.experiments where id = $1", [id]))[0].estimate;
    expect(plan.limits.maxTokens).toBe(stored.tokens);
  });
});

describe("4. the run protocol and claim tracing", () => {
  it("a complete run keeps the transcript; every claim cites gathered evidence or is labelled simulated opinion", async () => {
    const id = await approved();
    await runToEnd(owner, id);
    const r = ok(await Research.getResults(owner, id));
    const refs = new Set(ok(await Research.evidenceFor(owner, id)).map((e) => e.ref));
    const claims = [...r.themes, ...r.objections, ...r.recommendations, ...r.segments.best, ...r.segments.worst, r.confidence];
    for (const c of claims) {
      expect(["evidence", "simulated_opinion"]).toContain(c.basis);
      expect(c.basis === "evidence").toBe(c.evidenceIds.length > 0);
      for (const ref of c.evidenceIds) expect(refs.has(ref)).toBe(true);
    }
    expect(claims.some((c) => c.basis === "evidence")).toBe(true);
    expect(claims.some((c) => c.basis === "simulated_opinion")).toBe(true);
    // The evidence list is ours: the simulation (E0) plus what we gathered, never an engine's demo link.
    expect(r.evidence[0]).toMatchObject({ id: "E0", kind: "simulation" });
    expect(JSON.stringify(r.evidence)).not.toMatch(/example\.com\/research\/sample-source/);
    const tr = ok(await Research.transcriptFor(owner, id));
    expect(tr.stages.map((s) => s.stage)).toEqual([...Research.PROTOCOL]);
    expect(tr.stages[2].entries[0].speaker).toBe("Critic");
  });

  it("an engine that skips a protocol stage fails the run and every held credit comes back", async () => {
    const base = mockEngine({ now: () => clock.t });
    setEngineForTests({ ...base, getResults: async (ref) => {
      const out = await base.getResults(ref);
      return { ...out, transcript: { stages: (out.transcript.stages as { stage: string }[]).filter((s) => s.stage !== "adversarial_review") } as never };
    } });
    const before = await balance(t);
    const id = await approved();
    await runToEnd(owner, id);
    expect(ok(await Research.getStatus(owner, id))).toMatchObject({ status: "failed", error: expect.stringMatching(/incomplete/i) });
    expect(await balance(t)).toBe(before);
  });

  it("checks the transcript strictly: every persona alone first, all rounds, a critic, interviews, known speakers", () => {
    const keys = ["P01", "P02"];
    type Entry = { speaker: string; text: string; round?: number };
    const good: { stages: { stage: string; entries: Entry[] }[] } = { stages: [
      { stage: "individual_evaluation", entries: [{ speaker: "P01", text: "a" }, { speaker: "P02", text: "b" }] },
      { stage: "group_discussion", entries: [{ speaker: "P01", round: 1, text: "c" }, { speaker: "P02", round: 2, text: "d" }] },
      { stage: "adversarial_review", entries: [{ speaker: "critic", text: "e" }] },
      { stage: "interviews", entries: [{ speaker: "P02", text: "f" }] },
      { stage: "synthesising", entries: [] },
    ] };
    expect(checkTranscript(good, { personaKeys: keys, rounds: 2 }).ok).toBe(true);
    const bad = (f: (x: typeof good) => void) => { const x = structuredClone(good); f(x); return checkTranscript(x, { personaKeys: keys, rounds: 2 }); };
    expect(bad((x) => { x.stages[0].entries.pop(); }).ok).toBe(false);
    expect(bad((x) => { x.stages[1].entries[1].round = 1; }).ok).toBe(false);
    expect(bad((x) => { x.stages[2].entries[0].speaker = "P01"; }).ok).toBe(false);
    expect(bad((x) => { x.stages[3].entries = []; }).ok).toBe(false);
    expect(bad((x) => { x.stages[3].entries[0].speaker = "P99"; }).ok).toBe(false);
    expect(bad((x) => { x.stages.reverse(); }).ok).toBe(false);
  });

  it("drops citations to evidence we didn't gather", () => {
    const r = { confidence: { level: "low", reasons: ["x"], evidenceIds: ["E9"] }, themes: [{ rank: 1, label: "a", detail: "b", frequency: 0.5, severity: "low", evidenceIds: ["E1", "E7"] }],
      objections: [], recommendations: [], segments: { best: [], worst: [] }, findings: [], evidence: [{ id: "E1", title: "Engine link", url: "https://evil.example", kind: "web" }] } as never;
    const out = traceClaims(r, [{ ref: "E1", title: "Ours", url: "https://ours.example", kind: "web", publishedAt: null, retrievedAt: "2026-12-04T00:00:00Z" }]);
    expect(out.themes[0]).toMatchObject({ evidenceIds: ["E1"], basis: "evidence" });
    expect(out.confidence).toMatchObject({ evidenceIds: [], basis: "simulated_opinion" });
    expect(JSON.stringify(out.evidence)).not.toMatch(/evil/);
  });
});

describe("5. cross-model validation", () => {
  it("flags conflicts between two models in the same study", async () => {
    const study = randomUUID();
    const scored = (score: number): ResearchEngine => {
      const base = mockEngine({ now: () => clock.t });
      return { ...base, createExperiment: async (p) => base.createExperiment(p), getResults: async (ref) => {
        const out = await base.getResults(ref);
        const result = structuredClone(out.result) as Research.ResearchResultInput;
        result.scores = result.scores.map((s) => ({ ...s, score: s.label === "$99 a month" ? score : 50 }));
        result.findings = [{ dimension: "price_acceptance", subject: "$99 a month", value: score }];
        return { ...out, result };
      } };
    };
    setEngineForTests(scored(80));
    const a = await approved(owner, { ...INPUT, studyId: study });
    await runToEnd(owner, a);
    setEngineForTests(scored(30));
    // The second model is an Idea test: its tested prices are its options, so "$99 a month" lines up with the panel's.
    const b = await approved(owner, { ...INPUT, modelType: "idea_test", studyId: study, inputs: {
      problem: "Dental clinics lose bookings when nobody answers the phone during busy hours.", market: "b2b",
      pricing: { proposedPrice: 99, model: "subscription_monthly", pricePoints: [79, 99, 119] }, alternatives: [{ name: "Answering service", kind: "competitor" }],
      features: ["Books straight into the calendar"], personaCount: 12,
    } });
    await runToEnd(owner, b);
    const v = ok(await Research.validationsFor(owner, b));
    expect(v.find((x) => x.dimension === "price_acceptance")).toMatchObject({ verdict: "conflict", value: 30, otherValue: 80, otherModelName: "Buyer panel" });
    expect(v.find((x) => x.dimension === "option_score" && x.subject === "$99 a month")).toMatchObject({ verdict: "conflict", value: 30, otherValue: 80 });
    expect(ok(await Research.validationsFor(owner, a)).find((x) => x.dimension === "price_acceptance")).toMatchObject({ value: 80, otherValue: 30 });
    const ev = await db("select 1 from platform.events_outbox where type = 'research.validation_conflict' and payload->>'experimentId' = $1", [b]);
    expect(ev.length).toBe(1);
  });

  it("never compares a model with itself", () => {
    const r = { findings: [], scores: [{ kind: "option", label: "A", score: 10, n: 1 }], segments: { best: [], worst: [] }, objections: [] } as never;
    expect(compare({ modelType: "buyer_panel", result: r }, { modelType: "buyer_panel", result: r })).toEqual([]);
  });
});

describe("6. calibration store", () => {
  it("saves every prediction with an id, readable by another module only inside the same business", async () => {
    const id = await approved();
    await runToEnd(owner, id);
    const p = await withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => Research.predictionFor(q, id));
    expect(p).toMatchObject({ predictionId: expect.any(String), modelType: "buyer_panel", optionScores: expect.arrayContaining([expect.objectContaining({ label: "$99 a month" })]) });
    expect(p!.topObjections.length).toBeGreaterThan(0);
    expect(await withTenant({ tenantId: o, userId: otherOwner.userId, role: "owner" }, (q) => Research.predictionFor(q, id))).toBeNull();
    const ev = await db<{ payload: { predictionId: string } }>("select payload from platform.events_outbox where type = 'research.prediction_recorded' and payload->>'experimentId' = $1", [id]);
    expect(ev[0].payload.predictionId).toBe(p!.predictionId);
    expect(await withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => Research.resultForTenant(q, id))).toMatchObject({ verdict: expect.any(String) });
  });
});

describe("7. cost control", () => {
  it("shows up to N credits, refuses a stale or missing estimate, holds the credits and returns what wasn't used", async () => {
    const before = await balance(t);
    const id = await approved();
    const est = ok(await Research.estimateCost(owner, id));
    expect(est.credits).toBeGreaterThan(0);
    expect(est).not.toHaveProperty("tokens");
    expect(err(await Research.run(owner, meta, id))).toMatch(new RegExp(`up to ${est.credits} credits`));
    expect(err(await Research.run(owner, meta, id, { acceptedEstimateId: "stale" }))).toMatch(/cost has changed/);
    ok(await Research.run(owner, meta, id, { acceptedEstimateId: est.estimateId }));
    expect(await balance(t)).toBe(before - est.credits);
    await jobs(); clock.t += 300_000; await jobs();
    const row = (await db<{ credits_held: number; credits_charged: number }>("select credits_held, credits_charged from research.experiments where id = $1", [id]))[0];
    expect(row.credits_held).toBe(0);
    expect(row.credits_charged).toBeGreaterThan(0);
    expect(row.credits_charged).toBeLessThanOrEqual(est.credits);
    expect(await balance(t)).toBe(before - row.credits_charged);
    const usage = await db<{ op: string; kind: string }>("select op, kind from billing.credit_ledger where tenant_id = $1 and op = 'research_tokens' order by id desc limit 2", [t]);
    expect(usage.map((u) => u.kind).sort()).toEqual(["refund", "usage"]);
  });

  it("returns every held credit when the run fails or is cancelled", async () => {
    const before = await balance(t);
    const id = await approved();
    const est = ok(await Research.estimateCost(owner, id));
    ok(await Research.run(owner, meta, id, { acceptedEstimateId: est.estimateId }));
    ok(await Research.cancel(owner, meta, id));
    expect(await balance(t)).toBe(before);
  });

  it("refuses a run the business can't afford, and rounds beyond the plan", async () => {
    const poor = await business("Poor Co", 1);
    const poorOwner: Actor = { userId: await makeUser(poor, "owner"), tenantId: poor, role: "owner" };
    await acceptDisclaimer(poorOwner);
    const id = await approved(poorOwner);
    const est = ok(await Research.estimateCost(poorOwner, id));
    expect(err(await Research.run(poorOwner, meta, id, { acceptedEstimateId: est.estimateId }))).toMatch(/enough/);
    const starter = await business("Rounds Co");
    await db("update identity.tenants set plan_key = 'starter' where id = $1", [starter]);
    const sOwner: Actor = { userId: await makeUser(starter, "owner"), tenantId: starter, role: "owner" };
    await acceptDisclaimer(sOwner);
    const r = await approved(sOwner, { ...INPUT, inputs: { ...INPUT.inputs, rounds: 4 } });
    expect(err(await Research.estimateCost(sOwner, r))).toMatch(/up to 2 discussion rounds/);
  });

  it("charges no prepare fee by default; the super admin can switch one on without a code change", async () => {
    const before = await balance(t);
    await prepared();
    expect(await balance(t)).toBe(before);
    ok(await setResearchSettings(admin, meta, { prepareFeeCredits: 7 }) as never);
    try {
      await prepared();
      expect(await balance(t)).toBe(before - 7);
      expect((await db("select 1 from platform.audit_log where action = 'research.settings_changed'")).length).toBeGreaterThan(0);
      await expect(setResearchSettings(owner, meta, { prepareFeeCredits: 0 })).rejects.toBeInstanceOf(ForbiddenError);
    } finally {
      await setResearchSettings(admin, meta, DEFAULT_RESEARCH_SETTINGS);
    }
  });
});

describe("7b. the marketing department's monthly budget", () => {
  async function team() {
    const biz = await business("Budget Co");
    const bOwner: Actor = { userId: await makeUser(biz, "owner"), tenantId: biz, role: "owner" };
    const lead: Actor = { userId: await makeUser(biz, "marketing_lead"), tenantId: biz, role: "marketing_lead" };
    const member: Actor = { userId: await makeUser(biz, "marketing_member"), tenantId: biz, role: "marketing_member" };
    await acceptDisclaimer(bOwner, lead, member);
    return { biz, bOwner, lead, member };
  }
  const spent = async (biz: string) => (await db<{ n: number }>("select coalesce(sum(credits),0)::int n from marketing.spend where tenant_id = $1", [biz]))[0].n;

  it("a member runs within budget; the run's net charge is counted against the month", async () => {
    const { biz, bOwner, lead, member } = await team();
    ok(await Marketing.setBudget(bOwner, meta, { monthlyCredits: 100_000 }));
    const id = await prepared(member);
    ok(await Research.approveFocusGroup(lead, meta, id));
    const before = await balance(biz);
    await runToEnd(member, id);
    expect(ok(await Research.getStatus(member, id)).status).toBe("complete");
    const charged = before - (await balance(biz));
    expect(charged).toBeGreaterThan(0);
    expect(await spent(biz)).toBe(charged); // held, then the unused part handed back
  });

  it("over budget, a member's run waits for a lead: nothing is held, and it goes through once approved", async () => {
    const { biz, bOwner, lead, member } = await team();
    ok(await Marketing.setBudget(bOwner, meta, { monthlyCredits: 1 }));
    const id = await prepared(member);
    ok(await Research.approveFocusGroup(lead, meta, id));
    const est = ok(await Research.estimateCost(member, id));
    const before = await balance(biz);
    const r = await Research.run(member, meta, id, { acceptedEstimateId: est.estimateId });
    expect(r).toMatchObject({ ok: false, field: "budget" });
    expect(err(r)).toMatch(/budget/i);
    expect(await balance(biz)).toBe(before);
    expect(ok(await Research.getStatus(member, id)).status).toBe("awaiting_approval");
    const waiting = ok(await Marketing.inbox(lead));
    const a = waiting.find((x) => x.experimentId === id)!;
    expect(a).toMatchObject({ kind: "over_budget_run", credits: est.credits, status: "pending" });
    // Pressing run again files nothing new.
    expect(await Research.run(member, meta, id, { acceptedEstimateId: est.estimateId })).toMatchObject({ ok: false, field: "budget" });
    expect(ok(await Marketing.inbox(lead)).filter((x) => x.experimentId === id)).toHaveLength(1);
    ok(await Marketing.decide(lead, meta, { approvalId: a.id, decision: "approve" }));
    ok(await Research.run(member, meta, id, { acceptedEstimateId: est.estimateId }));
    expect(await balance(biz)).toBe(before - est.credits);
    const rows = await db<{ credits: number; approval_id: string | null }>("select credits, approval_id from marketing.spend where tenant_id = $1", [biz]);
    expect(rows).toEqual([{ credits: est.credits, approval_id: a.id }]);
  });

  it("asks again when a run is tried after a lead said no, and says it was turned down", async () => {
    const { bOwner, lead, member } = await team();
    ok(await Marketing.setBudget(bOwner, meta, { monthlyCredits: 1 }));
    const id = await prepared(member);
    ok(await Research.approveFocusGroup(lead, meta, id));
    const est = ok(await Research.estimateCost(member, id));
    const press = () => Research.run(member, meta, id, { acceptedEstimateId: est.estimateId });
    const waiting = async () => ok(await Marketing.inbox(lead)).filter((x) => x.experimentId === id);
    await press();
    const [first] = await waiting();
    ok(await Marketing.decide(lead, meta, { approvalId: first.id, decision: "reject", note: "Not this month" }));
    expect(await waiting()).toHaveLength(0);
    // Opening the cost page again must not make us forget the request (it saves the estimate afresh).
    ok(await Research.estimateCost(member, id));
    // Before: the refused request was reused for ever, so the person was told a lead had been asked when nobody had.
    expect(err(await press())).toMatch(/turned down/i);
    const [second] = await waiting();
    expect(second.id).not.toBe(first.id);
    await press();
    expect(await waiting()).toHaveLength(1);
    ok(await Marketing.decide(lead, meta, { approvalId: second.id, decision: "approve" }));
    ok(await Research.estimateCost(member, id));
    ok(await press());
  });

  it("the owner is never stopped by the budget, and a cancelled run gives its budget back", async () => {
    const { biz, bOwner } = await team();
    ok(await Marketing.setBudget(bOwner, meta, { monthlyCredits: 1 }));
    const id = await prepared(bOwner);
    ok(await Research.approveFocusGroup(bOwner, meta, id));
    const est = ok(await Research.estimateCost(bOwner, id));
    ok(await Research.run(bOwner, meta, id, { acceptedEstimateId: est.estimateId }));
    expect(await spent(biz)).toBe(est.credits);
    ok(await Research.cancel(bOwner, meta, id));
    expect(await spent(biz)).toBe(0);
  });
});

describe("8. tenant isolation and permissions", () => {
  it("one business's personas, evidence and focus groups are never visible to, or used in, another's runs", async () => {
    const mine = await approved();
    const mineIds = ok(await Research.focusGroupFor(owner, mine)).personas.map((p) => p.id);
    const theirs = await prepared(otherOwner);
    const theirIds = ok(await Research.focusGroupFor(otherOwner, theirs)).personas.map((p) => p.id);
    expect(theirIds.some((x) => mineIds.includes(x))).toBe(false);
    expect(err(await Research.focusGroupFor(otherOwner, mine))).toMatch(/doesn.t exist/);
    expect(err(await Research.evidenceFor(otherOwner, mine))).toMatch(/doesn.t exist/);
    expect(err(await Research.updatePersona(otherOwner, meta, mineIds[0], { label: "Hijack" }))).toMatch(/isn.t in your library/);
    expect(err(await Research.addPersona(otherOwner, meta, theirs, { personaId: mineIds[0] }))).toMatch(/isn.t in your library/);
    for (const table of ["personas", "evidence", "focus_groups", "focus_group_members", "predictions", "transcripts", "validations", "grounding"]) {
      const rows = await withTenant({ tenantId: o, userId: otherOwner.userId, role: "owner" }, (q) => q.query(`select tenant_id from research.${table}`));
      expect(rows.rows.every((r) => r.tenant_id === o)).toBe(true);
    }
    // Raw SQL can't attach another business's persona to a focus group.
    const g = (await db<{ id: string }>("select id from research.focus_groups where experiment_id = $1", [theirs]))[0].id;
    await expect(withTenant({ tenantId: o, userId: otherOwner.userId, role: "owner" }, (q) =>
      q.query("insert into research.focus_group_members(tenant_id, focus_group_id, persona_id, group_name) values ($1,$2,$3,'x')", [o, g, mineIds[0]]))).rejects.toThrow();
  });

  it("salespeople and platform staff can't prepare, see or approve research, and see no rows with raw SQL", async () => {
    const id = await prepared();
    for (const call of [() => Research.prepare(rep, meta, id), () => Research.focusGroupFor(rep, id), () => Research.approveFocusGroup(rep, meta, id),
      () => Research.estimateCost(rep, id), () => Research.evidenceFor(rep, id), () => Research.listPersonas(rep), () => Research.transcriptFor(rep, id),
      () => Research.approveFocusGroup(admin, meta, id), () => Research.focusGroupFor(admin, id)]) {
      await expect(call()).rejects.toBeInstanceOf(ForbiddenError);
    }
    for (const table of ["personas", "evidence", "focus_groups"]) {
      const rows = await withTenant({ tenantId: t, userId: rep.userId, role: "sales" }, (q) => q.query(`select 1 from research.${table}`));
      expect(rows.rowCount).toBe(0);
    }
  });

  it("a CMO can review and approve; approvals are audited with who did it", async () => {
    const id = await prepared(cmo);
    ok(await Research.approveFocusGroup(cmo, meta, id));
    const a = await db<{ actor_user_id: string }>("select actor_user_id from platform.audit_log where action = 'research.focus_group_approved' and target_id = $1", [id]);
    expect(a[0].actor_user_id).toBe(cmo.userId);
  });
});

describe("9. Learning feedback into personas", () => {
  it("stores what real customers said and folds it into that segment's personas on the next prepare", async () => {
    const biz = await business("Feedback Co");
    const bizOwner: Actor = { userId: await makeUser(biz, "owner"), tenantId: biz, role: "owner" };
    await acceptDisclaimer(bizOwner);
    const first = await prepared(bizOwner);
    const ownerPersonas = ok(await Research.focusGroupFor(bizOwner, first)).personas.filter((p) => p.groupName === "Practice owner");
    await withTenant({ tenantId: biz, userId: bizOwner.userId, role: "owner" }, (q) => publish(q, { type: "learning.grounding_updated",
      payload: { modelType: "buyer_panel", segment: "Practice owner", version: 4, phrases: [{ text: "Setup took our front desk a whole week", category: "timing", share: 0.4 },
        { text: "email me at a@b.example", category: "trust", share: 0.1 }, { text: "Nice people", category: "other", share: 0.1 }] } }));
    await dispatchEvents();
    const stored = await db<{ phrases: { text: string }[]; version: number }>("select phrases, version from research.grounding where tenant_id = $1", [biz]);
    expect(stored).toHaveLength(1);
    expect(stored[0].version).toBe(4);
    expect(JSON.stringify(stored[0].phrases)).not.toMatch(/a@b\.example/);
    const second = await prepared(bizOwner);
    const refreshed = ok(await Research.focusGroupFor(bizOwner, second)).personas.filter((p) => p.groupName === "Practice owner");
    expect(refreshed.map((p) => p.id).sort()).toEqual(ownerPersonas.map((p) => p.id).sort());
    expect(refreshed[0].objections[0]).toBe("Setup took our front desk a whole week");
    expect(refreshed[0].evidence[0]).toMatchObject({ kind: "customer_words", title: "What real customers said" });
    expect(refreshed[0].objections).not.toContain("Nice people");
    const ev = await db<{ payload: { personaIds: string[]; groundingVersion: number } }>("select payload from platform.events_outbox where type = 'research.personas_refreshed' and tenant_id = $1", [biz]);
    expect(ev[0].payload).toMatchObject({ groundingVersion: 4 });
    expect(ev[0].payload.personaIds.length).toBe(ownerPersonas.length);
    // The phrases reach the engine as "what real customers said" for that segment only.
    ok(await Research.approveFocusGroup(bizOwner, meta, second));
    await runToEnd(bizOwner, second);
    expect(plans.at(-1)!.grounding).toEqual([{ segment: "Practice owner", phrases: expect.any(Array) }]);
    // Another business never sees it.
    expect((await withTenant({ tenantId: o, userId: otherOwner.userId, role: "owner" }, (q) => q.query("select 1 from research.grounding"))).rowCount).toBe(0);
  });
});
