import { describe, it, expect, beforeAll } from "vitest";
import * as H from "@/products/run/hiring";
import { seedSpec } from "@/products/run/hiring/seeds";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/**
 * The Hiring pack's core (products/run/hiring): permissions on the server, tenant isolation, approved rules frozen, nobody
 * rejected without a person and a reason, credential checks that never count demo data, audit in the same transaction,
 * fairness reports that never expose a person's self-identification, and erasure.
 */

const meta = { ip: "203.0.113.7", userAgent: "vitest hiring" };
const RUN = { prove: false, launch: false, run: true };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ok = <T>(r: H.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const no = <T>(r: H.Result<T>) => { if (r.ok) throw new Error("expected a refusal"); return r; };

let t: string, o: string, owner: Actor, other: Actor, rep: Actor, mlead: Actor, launchOnly: Actor;
async function person(tenant: string, role: "owner" | "sales" | "marketing_lead", products = RUN): Promise<Actor> {
  return { userId: await makeUser(tenant, role), tenantId: tenant, role, products };
}
/** A sales-closer template, approved: no credentials needed, so a screen alone decides the outcome. */
async function approvedCloser(a: Actor) {
  const { templateId, versionId } = ok(await H.createTemplate(a, meta, { seedKey: "sales_closer" }));
  ok(await H.approveVersion(a, meta, { versionId, confirmRules: true }));
  return templateId;
}
const goodScreen = (applicationId: string) => ({ applicationId, answers: { years_closing: 3, hours_ok: true },
  scores: Object.fromEntries(seedSpec("sales_closer").questions.map((q) => [q.id, 4])) });

beforeAll(async () => {
  t = await makeTenant(); o = await makeTenant();
  owner = await person(t, "owner"); other = await person(o, "owner");
  rep = await person(t, "sales", { prove: false, launch: true, run: true }); mlead = await person(t, "marketing_lead", { prove: true, launch: false, run: true });
  launchOnly = { ...(await person(t, "owner")), products: { prove: false, launch: true, run: false } };
});

describe("permissions", () => {
  it("only owners of a business with Run switched on can use hiring", async () => {
    await expect(H.listTemplates(rep)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(H.listTemplates(mlead)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(H.createTemplate(launchOnly, meta, { seedKey: "sales_closer" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(H.decideApplication(rep, meta, { applicationId: crypto.randomUUID(), decision: "advance" })).rejects.toBeInstanceOf(ForbiddenError);
    expect(ok(await H.listTemplates(owner))).toBeInstanceOf(Array);
  });

  it("sales and marketing can't read hiring tables even with raw SQL (row-level security)", async () => {
    await approvedCloser(owner);
    const seen = await withTenant({ tenantId: t, userId: rep.userId, role: "sales" }, (q) => q.query("select id from hiring.templates"));
    expect(seen.rowCount).toBe(0);
    const ml = await withTenant({ tenantId: t, userId: mlead.userId, role: "marketing_lead" }, (q) => q.query("select id from hiring.candidates"));
    expect(ml.rowCount).toBe(0);
  });
});

describe("tenant isolation", () => {
  it("one business never sees or touches another's templates, candidates or applications", async () => {
    const tid = await approvedCloser(owner);
    const { candidateId } = ok(await H.addCandidate(owner, meta, { fullName: "Ada Okafor", email: "ada@example.test" }));
    const { applicationId } = ok(await H.openApplication(owner, meta, { candidateId, templateId: tid }));
    expect(ok(await H.listTemplates(other)).map((x) => x.id)).not.toContain(tid);
    expect(no(await H.openApplication(other, meta, { candidateId, templateId: tid })).error).toMatch(/wasn't found/);
    expect(no(await H.recordScreen(other, meta, goodScreen(applicationId))).error).toMatch(/wasn't found/);
    expect(no(await H.decideApplication(other, meta, { applicationId, decision: "reject", reason: "Trying to reject someone else's candidate" })).error).toMatch(/wasn't found/);
    expect(no(await H.candidateRecord(other, candidateId)).error).toMatch(/wasn't found/);
    for (const table of ["templates", "template_versions", "candidates", "applications", "timeline"]) {
      const rows = await withTenant({ tenantId: o, userId: other.userId, role: "owner" }, (q) => q.query(`select tenant_id from hiring.${table}`));
      expect(new Set(rows.rows.map((r) => r.tenant_id))).not.toContain(t);
    }
    await expect(withTenant({ tenantId: o, userId: other.userId, role: "owner" }, (q) =>
      q.query("insert into hiring.candidates(tenant_id, full_name, source) values ($1, 'Planted', 'manual')", [t]))).rejects.toThrow(/row-level security/);
  });
});

describe("role templates", () => {
  it("starts from a starter role as a draft, approves under the approver's name with the rules in words, and audits it", async () => {
    const { templateId, versionId } = ok(await H.createTemplate(owner, meta, { seedKey: "registered_nurse" }));
    expect(no(await H.approveVersion(owner, meta, { versionId })).field).toBe("confirmRules");
    const { rules } = ok(await H.approveVersion(owner, meta, { versionId, confirmRules: true }));
    expect(rules.join(" ")).toMatch(/night/i);
    const [v] = await db<{ status: string; approved_by: string }>("select status, approved_by from hiring.template_versions where id = $1", [versionId]);
    expect(v).toEqual({ status: "approved", approved_by: owner.userId });
    expect(await db("select 1 from platform.audit_log where action = 'hiring.template_approved' and target_id = $1 and actor_user_id = $2", [templateId, owner.userId])).toHaveLength(1);
    expect(await db("select 1 from platform.events_outbox where type = 'hiring.template_approved' and payload->>'templateId' = $1", [templateId])).toHaveLength(1);
  });

  it("never changes approved rules: editing starts version 2, and the database refuses a direct edit", async () => {
    const { templateId, versionId } = ok(await H.createTemplate(owner, meta, { seedKey: "dental_assistant" }));
    ok(await H.approveVersion(owner, meta, { versionId, confirmRules: true }));
    const s = seedSpec("dental_assistant"); s.thresholds.advance = 60;
    expect(ok(await H.saveDraft(owner, meta, { templateId, spec: s })).version).toBe(2);
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) =>
      q.query("update hiring.template_versions set spec = '{}'::jsonb where id = $1", [versionId]))).rejects.toThrow(/can't be edited/);
  });

  it("refuses a template that asks about a protected characteristic", async () => {
    const s = seedSpec("sales_closer");
    s.knockouts.push({ id: "age", label: "Under 40", field: "age", op: "lte", value: 40 });
    expect(no(await H.createTemplate(owner, meta, { spec: s })).error).toMatch(/protected/);
  });
});

describe("screening and the human decision", () => {
  it("runs the rules, ranks the shortlist and lets a person advance", async () => {
    const tid = await approvedCloser(owner);
    const { candidateId } = ok(await H.addCandidate(owner, meta, { fullName: "Bola Ade", phone: "+15125550123" }));
    const { applicationId } = ok(await H.openApplication(owner, meta, { candidateId, templateId: tid }));
    const ev = ok(await H.recordScreen(owner, meta, goodScreen(applicationId)));
    expect(ev).toMatchObject({ outcome: "review", score: 80 });
    expect(ok(await H.shortlist(owner)).find((r) => r.applicationId === applicationId)).toMatchObject({ stage: "review", score: 80, name: "Bola Ade" });
    expect(ok(await H.decideApplication(owner, meta, { applicationId, decision: "advance" }))).toEqual({ stage: "advanced" });
    expect(no(await H.decideApplication(owner, meta, { applicationId, decision: "reject", reason: "Changed my mind about this one" })).error).toMatch(/already been decided/);
    expect(await db("select 1 from platform.audit_log where action = 'hiring.candidate_advanced' and target_id = $1", [applicationId])).toHaveLength(1);
    const kinds = (await db<{ kind: string }>("select kind from hiring.timeline where application_id = $1 order by id", [applicationId])).map((r) => r.kind);
    expect(kinds).toEqual(["applied", "evaluated", "advanced"]);
  });

  it("accepts only the template's own rule fields and questions", async () => {
    const tid = await approvedCloser(owner);
    const { candidateId } = ok(await H.addCandidate(owner, meta, { fullName: "Chi Eze" }));
    const { applicationId } = ok(await H.openApplication(owner, meta, { candidateId, templateId: tid }));
    expect(no(await H.recordScreen(owner, meta, { ...goodScreen(applicationId), answers: { years_closing: 3, hours_ok: true, marital_status: "single" } })).field).toBe("answers");
    expect(no(await H.recordScreen(owner, meta, { ...goodScreen(applicationId), scores: { made_up: 5 } })).field).toBe("scores");
  });

  it("never rejects without a person and a reason, and a failed rule can't be advanced past", async () => {
    const tid = await approvedCloser(owner);
    const { candidateId } = ok(await H.addCandidate(owner, meta, { fullName: "Dayo Bello" }));
    const { applicationId } = ok(await H.openApplication(owner, meta, { candidateId, templateId: tid }));
    const ev = ok(await H.recordScreen(owner, meta, { ...goodScreen(applicationId), answers: { years_closing: 0, hours_ok: true } }));
    expect(ev.outcome).toBe("recommend_reject");
    expect((await db<{ stage: string }>("select stage from hiring.applications where id = $1", [applicationId]))[0].stage).toBe("recommend_reject");
    expect(no(await H.decideApplication(owner, meta, { applicationId, decision: "advance" })).error).toMatch(/rule isn't met/);
    expect(no(await H.decideApplication(owner, meta, { applicationId, decision: "reject", reason: "no" })).field).toBe("reason");
    // The database holds the same line, even for a direct write.
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) =>
      q.query("update hiring.applications set stage = 'rejected', decided_by = $2, decided_at = now(), decision_reason = null where id = $1", [applicationId, owner.userId]))).rejects.toThrow(/check constraint/);
    const someoneElse = await makeUser(t, "owner");
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) =>
      q.query("update hiring.applications set stage = 'rejected', decided_by = $2, decided_at = now(), decision_reason = 'Not enough experience' where id = $1", [applicationId, someoneElse]))).rejects.toThrow(/person making it/);
    ok(await H.decideApplication(owner, meta, { applicationId, decision: "reject", reason: "Under a year of closing experience." }));
    const [a] = await db<{ stage: string; decided_by: string; decision_reason: string }>("select stage, decided_by, decision_reason from hiring.applications where id = $1", [applicationId]);
    expect(a).toEqual({ stage: "rejected", decided_by: owner.userId, decision_reason: "Under a year of closing experience." });
    expect(await db("select 1 from platform.audit_log where action = 'hiring.candidate_rejected' and target_id = $1 and reason is not null", [applicationId])).toHaveLength(1);
  });
});

describe("credential checks", () => {
  it("stores demo checks as demo and never treats them as verified; a person's own check counts", async () => {
    const { templateId, versionId } = ok(await H.createTemplate(owner, meta, { seedKey: "registered_nurse" }));
    ok(await H.approveVersion(owner, meta, { versionId, confirmRules: true }));
    const { candidateId } = ok(await H.addCandidate(owner, meta, { fullName: "Maria Lopez", npi: "1234567893", state: "CA" }));
    const { applicationId } = ok(await H.openApplication(owner, meta, { candidateId, templateId }));
    const rn = seedSpec("registered_nurse");
    ok(await H.recordScreen(owner, meta, { applicationId, answers: { license_active: true, nrp_certified: true, years_ld: 3, night_shift: true },
      scores: Object.fromEntries(rn.questions.map((q) => [q.id, 5])) }));
    const sum = ok(await H.runCredentialChecks(owner, meta, { candidateId }));
    expect(sum).toEqual({ registry: "demo", exclusion: "demo", demo: true });
    expect((await db<{ stage: string }>("select stage from hiring.applications where id = $1", [applicationId]))[0].stage).toBe("incomplete");
    expect(no(await H.recordManualCredential(owner, meta, { candidateId, kind: "exclusion", status: "verified", note: "Looked it up" })).field).toBe("kind");
    ok(await H.recordManualCredential(owner, meta, { candidateId, kind: "nursing_license", status: "verified", state: "CA", expiresOn: "2028-06-30",
      note: "California Board of Registered Nursing licence lookup", proofUrl: "https://search.dca.ca.gov/" }));
    // Still incomplete: the exclusion lists were only checked against demo data.
    expect((await db<{ stage: string }>("select stage from hiring.applications where id = $1", [applicationId]))[0].stage).toBe("incomplete");
    const rec = ok(await H.candidateRecord(owner, candidateId));
    expect(rec.checks.map((c) => String(c.status)).sort()).toEqual(["demo", "demo", "verified"]);
  });
});

describe("fairness", () => {
  it("counts pass rates by self-identified group, flags under four fifths, and exports an audited CSV", async () => {
    const tid = await approvedCloser(owner);
    const mk = async (group: string, pass: boolean) => {
      const { candidateId } = ok(await H.addCandidate(owner, meta, { fullName: `Candidate ${group} ${crypto.randomUUID().slice(0, 4)}` }));
      const { applicationId } = ok(await H.openApplication(owner, meta, { candidateId, templateId: tid }));
      ok(await H.recordScreen(owner, meta, pass ? goodScreen(applicationId) : { ...goodScreen(applicationId), answers: { years_closing: 0, hours_ok: true } }));
      ok(await H.recordSelfId(t, { applicationId, group }));
    };
    for (let i = 0; i < 10; i++) await mk("Group A", i < 8);
    for (let i = 0; i < 10; i++) await mk("Group B", i < 5);
    const day = new Date().toISOString().slice(0, 10);
    const r = ok(await H.fairnessReport(owner, { templateId: tid, stage: "screen", from: "2026-01-01", to: day }));
    expect(r.rates).toEqual([{ group: "Group A", n: 10, passed: 8, rate: 0.8, suppressed: false }, { group: "Group B", n: 10, passed: 5, rate: 0.5, suppressed: false }]);
    expect(r.impact.alerts).toHaveLength(1);
    const ex = ok(await H.exportFairnessAudit(owner, meta, { templateId: tid, stage: "screen", from: "2026-01-01", to: day }));
    expect(ex.csv).toContain("below four-fifths");
    expect(await db("select 1 from platform.audit_log where action = 'hiring.fairness_exported' and target_id = $1", [tid])).toHaveLength(1);
  });

  it("self-identification can never be read row by row, not even by the owner or platform staff", async () => {
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query("select * from hiring.self_id"))).rejects.toThrow(/permission denied/);
    await expect(db("select * from hiring.self_id")).rejects.toThrow(/permission denied/);
  });
});

describe("erasure", () => {
  it("removes personal data, checks and self-identification, keeps anonymous outcomes, and audits it", async () => {
    const tid = await approvedCloser(owner);
    const { candidateId } = ok(await H.addCandidate(owner, meta, { fullName: "Efe Obi", email: "efe@example.test", phone: "+15125550999" }));
    const { applicationId } = ok(await H.openApplication(owner, meta, { candidateId, templateId: tid }));
    ok(await H.recordScreen(owner, meta, goodScreen(applicationId)));
    ok(await H.recordSelfId(t, { applicationId, group: "Group C" }));
    ok(await H.runCredentialChecks(owner, meta, { candidateId }));
    expect(no(await H.eraseCandidate(owner, meta, { candidateId })).field).toBe("confirm");
    ok(await H.eraseCandidate(owner, meta, { candidateId, confirm: true }));
    const [c] = await db<{ full_name: string; email: string | null; phone: string | null }>("select full_name, email, phone from hiring.candidates where id = $1", [candidateId]);
    expect(c).toEqual({ full_name: "Erased candidate", email: null, phone: null });
    expect(await db("select 1 from hiring.credential_checks where candidate_id = $1", [candidateId])).toHaveLength(0);
    const [a] = await db<{ answers: object; stage: string; score: string }>("select answers, stage, score from hiring.applications where id = $1", [applicationId]);
    expect(a).toEqual({ answers: {}, stage: "review", score: "80.0" });
    // Their self-identification is gone: the role's report now counts this application as "Not given".
    const day = new Date().toISOString().slice(0, 10);
    const groups = ok(await H.fairnessReport(owner, { templateId: tid, stage: "screen", from: "2026-01-01", to: day })).rates.map((g) => g.group);
    expect(groups).toEqual(["Not given"]);
    expect(await db("select 1 from platform.audit_log where action = 'hiring.candidate_erased' and target_id = $1", [candidateId])).toHaveLength(1);
    expect(no(await H.runCredentialChecks(owner, meta, { candidateId })).error).toMatch(/wasn't found/);
  });
});
