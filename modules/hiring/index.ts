import "server-only";
import { z } from "zod";
import { assertCan, type Actor, type Permission } from "@/modules/identity/permissions";
import { withSystem, withTenant } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { audit } from "@/shared/security/audit";
import { publish } from "@/shared/events/outbox";
import * as I from "@/modules/integrations";
import { TemplateSpec, PROTECTED, CREDENTIAL_KINDS, type Spec, type CredentialKind, type CredentialStatus } from "./spec";
import { evaluate, describeRules, type CredentialFact, type Evaluation, type Outcome } from "./rules";
import { SEED_TEMPLATES, seedSpec, type SeedKey } from "./seeds";
import { passRates, adverseImpact, auditCsv, type GroupRate, type Impact } from "./fairness";

/**
 * The Hiring pack's core (Run; docs/hiring-pack-design.md, prompts H2, H4 and H6 in part). Role templates with versions
 * the owner approves, the candidate record, applications scored by the rules engine, credential checks with proof,
 * a person's advance-or-reject decision, fairness reports and erasure.
 *
 * What this module deliberately does not do yet (needs the agent core, channels and Results engine first): the voice
 * screener and the separate scoring call (H3), the sourcer, scheduler and ATS sync (H4), the recruiter workspace screens
 * (H5), hiring results and the learning loop (H6). Scores therefore arrive here from a person or, later, the scorer.
 *
 * Rules: every command checks a permission on the server and runs in one tenant transaction; sensitive actions are
 * audited in the same transaction; events carry ids only; nobody is rejected without a person and a reason; no
 * template may ask about a protected characteristic; self-identification is never read row by row.
 */

/** What every hiring command returns. */
export type Result<T = undefined> = { ok: true; message: string; data: T } | { ok: false; error: string; field?: string };
/** The caller's IP and user agent, for the audit log. */
export type Meta = { ip: string; userAgent: string };
export { SEED_TEMPLATES, describeRules };
/** Hiring pack types, re-exported for screens. */
export type { Spec, Evaluation, Outcome, GroupRate, Impact };

const fail = (error: string, field?: string): { ok: false; error: string; field?: string } => ({ ok: false, error, ...(field ? { field } : {}) });
const done = <T>(message: string, data: T): Result<T> => ({ ok: true, message, data });
const uuid = z.string().uuid();
const today = () => new Date().toISOString().slice(0, 10);
const meta4 = (m: Meta) => ({ ip: m.ip.slice(0, 100), userAgent: m.userAgent.slice(0, 400) });

/** Runs fn in the actor's business after checking the permission (which also needs Run switched on). */
async function as<T>(actor: Actor, perm: Permission, fn: (q: Queryable, tenantId: string) => Promise<T>): Promise<T> {
  assertCan(actor, perm, { tenantId: actor.tenantId });
  const tenantId = actor.tenantId!;
  return withTenant({ tenantId, userId: actor.userId, role: actor.role as "owner" }, (q) => fn(q, tenantId));
}

async function timeline(q: Queryable, t: { tenantId: string; candidateId: string; applicationId?: string | null; kind: string; detail?: Record<string, unknown>; actor: string | null }) {
  await q.query("insert into hiring.timeline(tenant_id, candidate_id, application_id, kind, detail, actor_user_id) values ($1, $2, $3, $4, $5::jsonb, $6)",
    [t.tenantId, t.candidateId, t.applicationId ?? null, t.kind, JSON.stringify(t.detail ?? {}), t.actor]);
}

/** Zod's first message, for a refusal the screen can show next to the field. */
function firstIssue(e: z.ZodError): { error: string; field?: string } {
  const i = e.issues[0];
  return { error: i?.message ?? "Check the details and try again", field: i?.path.map(String).join(".") || undefined };
}

// ---------- Role templates ----------

/** A template as screens show it: its versions, the one in use and the rules in plain words. */
export type TemplateView = { id: string; name: string; seedKey: string | null; approved: { id: string; version: number; rules: string[] } | null;
  draft: { id: string; version: number; spec: Spec } | null };

const CreateTemplate = z.union([
  z.object({ seedKey: z.enum(Object.keys(SEED_TEMPLATES) as [SeedKey, ...SeedKey[]]) }).strict(),
  z.object({ spec: z.unknown() }).strict(),
]);

/** Starts a template from a starter role or from a full spec. Version 1 is a draft until the owner approves its rules. */
export function createTemplate(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ templateId: string; versionId: string }>> {
  return as(actor, "hiring.manage", async (q, tenantId) => {
    const p = CreateTemplate.safeParse(input);
    if (!p.success) return fail("Pick a starter role or give a full template.");
    const seedKey = "seedKey" in p.data ? p.data.seedKey : null;
    const parsed = TemplateSpec.safeParse(seedKey ? seedSpec(seedKey) : (p.data as { spec: unknown }).spec);
    if (!parsed.success) return fail(...Object.values(firstIssue(parsed.error)) as [string, string?]);
    const t = (await q.query<{ id: string }>("insert into hiring.templates(tenant_id, name, seed_key, created_by) values ($1, $2, $3, $4) returning id",
      [tenantId, parsed.data.roleName, seedKey, actor.userId])).rows[0];
    const v = (await q.query<{ id: string }>("insert into hiring.template_versions(tenant_id, template_id, version, spec, created_by) values ($1, $2, 1, $3::jsonb, $4) returning id",
      [tenantId, t.id, JSON.stringify(parsed.data), actor.userId])).rows[0];
    await audit(q, { action: "hiring.template_created", targetType: "hiring_template", targetId: t.id, ...meta4(meta), metadata: { seedKey, roleName: parsed.data.roleName } });
    return done("Template saved as a draft. Read its rules and approve them to start using it.", { templateId: t.id, versionId: v.id });
  });
}

/** Saves changes as a draft: edits the current draft, or starts a new version after an approved one (approved rules never change). */
export function saveDraft(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ versionId: string; version: number }>> {
  return as(actor, "hiring.manage", async (q, tenantId) => {
    const p = z.object({ templateId: uuid, spec: z.unknown() }).strict().safeParse(input);
    if (!p.success) return fail("That template wasn't found.");
    const parsed = TemplateSpec.safeParse(p.data.spec);
    if (!parsed.success) return fail(...Object.values(firstIssue(parsed.error)) as [string, string?]);
    const latest = (await q.query<{ id: string; version: number; status: string }>(
      "select id, version, status from hiring.template_versions where template_id = $1 order by version desc limit 1 for update", [p.data.templateId])).rows[0];
    if (!latest) return fail("That template wasn't found.");
    let row: { id: string; version: number };
    if (latest.status === "draft") {
      await q.query("update hiring.template_versions set spec = $2::jsonb where id = $1", [latest.id, JSON.stringify(parsed.data)]);
      row = latest;
    } else {
      row = (await q.query<{ id: string; version: number }>(
        "insert into hiring.template_versions(tenant_id, template_id, version, spec, created_by) values ($1, $2, $3, $4::jsonb, $5) returning id, version",
        [tenantId, p.data.templateId, latest.version + 1, JSON.stringify(parsed.data), actor.userId])).rows[0];
    }
    await audit(q, { action: "hiring.template_draft_saved", targetType: "hiring_template", targetId: p.data.templateId, ...meta4(meta), metadata: { version: row.version } });
    return done("Draft saved. Approve it to use the new rules.", { versionId: row.id, version: row.version });
  });
}

/**
 * Approves a draft's rules, under the approving person's name, and retires the version it replaces. Candidates already
 * screened keep the version they were screened with (each application records its version).
 */
export function approveVersion(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ rules: string[] }>> {
  return as(actor, "hiring.manage", async (q) => {
    const p = z.object({ versionId: uuid, confirmRules: z.literal(true) }).strict().safeParse(input);
    if (!p.success) return fail("Read the rules and tick that you approve them.", "confirmRules");
    const v = (await q.query<{ id: string; template_id: string; version: number; status: string; spec: unknown }>(
      "select id, template_id, version, status, spec from hiring.template_versions where id = $1 for update", [p.data.versionId])).rows[0];
    if (!v) return fail("That version wasn't found.");
    if (v.status !== "draft") return fail("This version is already approved or retired.");
    const spec = TemplateSpec.safeParse(v.spec);
    if (!spec.success) return fail(firstIssue(spec.error).error);
    await q.query("update hiring.template_versions set status = 'retired' where template_id = $1 and status = 'approved'", [v.template_id]);
    await q.query("update hiring.template_versions set status = 'approved', approved_by = $2, approved_at = now() where id = $1", [v.id, actor.userId]);
    const rules = describeRules(spec.data);
    await audit(q, { action: "hiring.template_approved", targetType: "hiring_template", targetId: v.template_id, ...meta4(meta), metadata: { version: v.version, rules } });
    await publish(q, { type: "hiring.template_approved", payload: { templateId: v.template_id, version: v.version } });
    return done(`Version ${v.version} approved. New screens use these rules.`, { rules });
  });
}

/** Every template with the version in use (and its rules in words) and any draft. */
export function listTemplates(actor: Actor): Promise<Result<TemplateView[]>> {
  return as(actor, "hiring.manage", async (q) => {
    const rows = (await q.query<{ id: string; name: string; seed_key: string | null; vid: string | null; version: number | null; status: string | null; spec: Spec | null }>(
      `select t.id, t.name, t.seed_key, v.id vid, v.version, v.status, v.spec from hiring.templates t
       left join hiring.template_versions v on v.template_id = t.id and v.status in ('approved', 'draft')
       where t.archived_at is null order by t.created_at, v.version`)).rows;
    const by = new Map<string, TemplateView>();
    for (const r of rows) {
      const t = by.get(r.id) ?? { id: r.id, name: r.name, seedKey: r.seed_key, approved: null, draft: null };
      if (r.status === "approved" && r.spec) t.approved = { id: r.vid!, version: r.version!, rules: describeRules(r.spec) };
      if (r.status === "draft" && r.spec) t.draft = { id: r.vid!, version: r.version!, spec: r.spec };
      by.set(r.id, t);
    }
    return done("Done", [...by.values()]);
  });
}

// ---------- Candidates and applications ----------

const AddCandidate = z.object({
  fullName: z.string().trim().min(2, "Add the candidate's full name").max(120),
  email: z.string().trim().toLowerCase().email("That email doesn't look right").max(254).optional().nullable(),
  phone: z.string().trim().regex(/^\+[1-9][0-9]{6,14}$/, "Write the phone number with the country code, like +15125550100").optional().nullable(),
  npi: z.string().trim().regex(/^[0-9]{10}$/, "An NPI is 10 digits").optional().nullable(),
  state: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, "Use the two-letter state code").optional().nullable(),
  source: z.enum(["ats", "careers_page", "email", "referral", "manual", "sourcer"]).default("manual"),
}).strict();

/** Adds a candidate to the business's candidate record. Names and contact details never leave this module's tables. */
export function addCandidate(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ candidateId: string }>> {
  return as(actor, "hiring.manage", async (q, tenantId) => {
    const p = AddCandidate.safeParse(input);
    if (!p.success) return fail(...Object.values(firstIssue(p.error)) as [string, string?]);
    const c = p.data;
    const id = (await q.query<{ id: string }>(
      "insert into hiring.candidates(tenant_id, full_name, email, phone, npi, state, source, created_by) values ($1,$2,$3,$4,$5,$6,$7,$8) returning id",
      [tenantId, c.fullName, c.email ?? null, c.phone ?? null, c.npi ?? null, c.state ?? null, c.source, actor.userId])).rows[0].id;
    await timeline(q, { tenantId, candidateId: id, kind: "added", detail: { source: c.source }, actor: actor.userId });
    await audit(q, { action: "hiring.candidate_added", targetType: "hiring_candidate", targetId: id, ...meta4(meta), metadata: { source: c.source } });
    return done("Candidate added.", { candidateId: id });
  });
}

/** Opens an application for a candidate against a template's approved version. */
export function openApplication(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ applicationId: string; version: number }>> {
  return as(actor, "hiring.manage", async (q, tenantId) => {
    const p = z.object({ candidateId: uuid, templateId: uuid }).strict().safeParse(input);
    if (!p.success) return fail("Pick a candidate and a role.");
    const cand = (await q.query<{ erased_at: Date | null }>("select erased_at from hiring.candidates where id = $1", [p.data.candidateId])).rows[0];
    if (!cand || cand.erased_at) return fail("That candidate wasn't found.");
    const v = (await q.query<{ id: string; version: number }>("select id, version from hiring.template_versions where template_id = $1 and status = 'approved'", [p.data.templateId])).rows[0];
    if (!v) return fail("Approve this role's rules before screening candidates for it.", "templateId");
    const open = (await q.query("select 1 from hiring.applications where candidate_id = $1 and template_version_id in (select id from hiring.template_versions where template_id = $2) and stage not in ('advanced','rejected','withdrawn')",
      [p.data.candidateId, p.data.templateId])).rowCount;
    if (open) return fail("This candidate already has an open application for this role.");
    const id = (await q.query<{ id: string }>("insert into hiring.applications(tenant_id, candidate_id, template_version_id) values ($1,$2,$3) returning id",
      [tenantId, p.data.candidateId, v.id])).rows[0].id;
    await timeline(q, { tenantId, candidateId: p.data.candidateId, applicationId: id, kind: "applied", detail: { templateId: p.data.templateId, version: v.version }, actor: actor.userId });
    await audit(q, { action: "hiring.application_opened", targetType: "hiring_application", targetId: id, ...meta4(meta), metadata: { templateId: p.data.templateId, version: v.version } });
    return done("Application opened.", { applicationId: id, version: v.version });
  });
}

/** The latest credential fact of each kind (and state) for a candidate. */
async function credentialFacts(q: Queryable, candidateId: string): Promise<CredentialFact[]> {
  const rows = (await q.query<{ kind: CredentialKind; status: CredentialStatus; state: string | null; expires_on: string | null }>(
    `select distinct on (kind, coalesce(state, '')) kind, status, state, to_char(expires_on, 'YYYY-MM-DD') expires_on
     from hiring.credential_checks where candidate_id = $1 order by kind, coalesce(state, ''), checked_at desc, id`, [candidateId])).rows;
  return rows.map((r) => ({ kind: r.kind, status: r.status, state: r.state, expiresOn: r.expires_on }));
}

/** Re-runs the rules for one open application and stores the answer. Returns null when it is already decided. */
async function reevaluate(q: Queryable, applicationId: string, actorId: string | null): Promise<Evaluation | null> {
  const a = (await q.query<{ tenant_id: string; candidate_id: string; stage: string; answers: Record<string, unknown>; scores: Record<string, number>; spec: unknown }>(
    `select a.tenant_id, a.candidate_id, a.stage, a.answers, a.scores, v.spec from hiring.applications a
     join hiring.template_versions v on v.id = a.template_version_id where a.id = $1 for update of a`, [applicationId])).rows[0];
  if (!a || ["advanced", "rejected", "withdrawn"].includes(a.stage)) return null;
  const spec = TemplateSpec.parse(a.spec);
  const ev = evaluate(spec, { answers: a.answers, scores: a.scores, credentials: await credentialFacts(q, a.candidate_id) }, today());
  await q.query("update hiring.applications set stage = $2, evaluation = $3::jsonb, score = $4 where id = $1", [applicationId, ev.outcome, JSON.stringify(ev), ev.score]);
  await timeline(q, { tenantId: a.tenant_id, candidateId: a.candidate_id, applicationId, kind: "evaluated", detail: { outcome: ev.outcome, score: ev.score }, actor: actorId });
  await publish(q, { type: "hiring.application_evaluated", payload: { applicationId, outcome: ev.outcome } });
  return ev;
}

const Screen = z.object({
  applicationId: uuid,
  /** Structured answers the knockouts read: yes/no, a number, or a short choice. Never free text about the person. */
  answers: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,39}$/), z.union([z.boolean(), z.number().finite(), z.string().max(100)])),
  /** Per-question scores, 0 to 5. */
  scores: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,39}$/), z.number().min(0).max(5)),
}).strict();

/**
 * Records a screen's structured answers and per-question scores (from a person today; from the separate scoring step
 * once H3 lands), then runs the rules. Only the template's own knockout fields and question ids are accepted.
 */
export function recordScreen(actor: Actor, meta: Meta, input: unknown): Promise<Result<Evaluation>> {
  return as(actor, "hiring.manage", async (q) => {
    const p = Screen.safeParse(input);
    if (!p.success) return fail(...Object.values(firstIssue(p.error)) as [string, string?]);
    const a = (await q.query<{ stage: string; spec: unknown }>(
      "select a.stage, v.spec from hiring.applications a join hiring.template_versions v on v.id = a.template_version_id where a.id = $1", [p.data.applicationId])).rows[0];
    if (!a) return fail("That application wasn't found.");
    if (["advanced", "rejected", "withdrawn"].includes(a.stage)) return fail("This candidate has already been decided.");
    const spec = TemplateSpec.parse(a.spec);
    const fields = new Set(spec.knockouts.map((k) => k.field)), qids = new Set(spec.questions.map((x) => x.id));
    const extraA = Object.keys(p.data.answers).find((k) => !fields.has(k) || PROTECTED.test(k.replace(/_/g, " ")));
    if (extraA) return fail(`“${extraA}” isn't one of this role's rules.`, "answers");
    const extraS = Object.keys(p.data.scores).find((k) => !qids.has(k));
    if (extraS) return fail(`“${extraS}” isn't one of this role's questions.`, "scores");
    await q.query("update hiring.applications set answers = $2::jsonb, scores = $3::jsonb where id = $1", [p.data.applicationId, JSON.stringify(p.data.answers), JSON.stringify(p.data.scores)]);
    const ev = (await reevaluate(q, p.data.applicationId, actor.userId))!;
    await audit(q, { action: "hiring.screen_recorded", targetType: "hiring_application", targetId: p.data.applicationId, ...meta4(meta), metadata: { outcome: ev.outcome, score: ev.score } });
    return done(ev.outcome === "incomplete" ? "Saved. Some answers or checks are still missing." : "Saved. The candidate is ready for a person to review.", ev);
  });
}

// ---------- Credential checks ----------

/** First and last name from the candidate's full name: the first word and the last word. */
function nameParts(full: string): { firstName: string; lastName: string } {
  const w = full.trim().split(/\s+/);
  return { firstName: w[0] ?? "", lastName: w.length > 1 ? w[w.length - 1] : "" };
}

async function storeCheck(q: Queryable, c: { tenantId: string; candidateId: string; kind: CredentialKind; status: CredentialStatus; state?: string | null; expiresOn?: string | null; label: string; proof: Record<string, unknown>; by: string | null }) {
  await q.query(`insert into hiring.credential_checks(tenant_id, candidate_id, kind, status, state, expires_on, source_label, proof, checked_by)
    values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)`, [c.tenantId, c.candidateId, c.kind, c.status, c.state ?? null, c.expiresOn ?? null, c.label.slice(0, 80), JSON.stringify(c.proof), c.by]);
  await timeline(q, { tenantId: c.tenantId, candidateId: c.candidateId, kind: "credential_checked", detail: { kind: c.kind, status: c.status, source: c.label }, actor: c.by });
  await publish(q, { type: "hiring.credential_checked", payload: { candidateId: c.candidateId, kind: c.kind, status: c.status } });
}

async function reevaluateOpen(q: Queryable, candidateId: string, actorId: string | null) {
  const open = (await q.query<{ id: string }>("select id from hiring.applications where candidate_id = $1 and stage not in ('advanced','rejected','withdrawn') and scores <> '{}'::jsonb", [candidateId])).rows;
  for (const a of open) await reevaluate(q, a.id, actorId);
}

/** The result of the automatic checks, as screens show it. */
export type CheckSummary = { registry: CredentialStatus | null; exclusion: CredentialStatus; demo: boolean };

/**
 * Checks a candidate against the federal exclusion lists and, when they have an NPI, the national provider registry.
 * Stores each answer with its proof, then re-runs the rules for their open applications. A demo or failed check is
 * stored as such and never counts as checked.
 */
export function runCredentialChecks(actor: Actor, meta: Meta, input: unknown): Promise<Result<CheckSummary>> {
  return as(actor, "hiring.manage", async (q, tenantId) => {
    const p = z.object({ candidateId: uuid }).strict().safeParse(input);
    if (!p.success) return fail("That candidate wasn't found.");
    const c = (await q.query<{ full_name: string; npi: string | null; state: string | null; erased_at: Date | null }>(
      "select full_name, npi, state, erased_at from hiring.candidates where id = $1", [p.data.candidateId])).rows[0];
    if (!c || c.erased_at) return fail("That candidate wasn't found.");
    const who = { ...nameParts(c.full_name), npi: c.npi, state: c.state };
    if (!who.lastName) return fail("Add the candidate's last name before checking credentials.", "fullName");

    let registry: CredentialStatus | null = null;
    if (c.npi) {
      const r = await I.lookupRegistry(q, who);
      const rec = r.records.find((x) => x.npi === c.npi);
      registry = r.source === "demo" ? "demo" : r.source === "error" ? "error" : !rec ? "not_found" : rec.active ? "verified" : "expired";
      await storeCheck(q, { tenantId, candidateId: p.data.candidateId, kind: "clinician_npi", status: registry, state: c.state, label: r.label, by: actor.userId,
        proof: { source: r.source, retrievedAt: r.retrievedAt, npi: c.npi, record: rec ?? null } });
    }
    const ex = await I.checkExclusions(q, who);
    await storeCheck(q, { tenantId, candidateId: p.data.candidateId, kind: "exclusion", status: ex.status, label: "Federal exclusion lists", by: actor.userId,
      proof: { lists: ex.lists } });
    await reevaluateOpen(q, p.data.candidateId, actor.userId);
    await audit(q, { action: "hiring.credentials_checked", targetType: "hiring_candidate", targetId: p.data.candidateId, ...meta4(meta), metadata: { registry, exclusion: ex.status } });
    const demo = registry === "demo" || ex.status === "demo";
    return done(demo ? "Checked against demo data only: live credential sources aren't switched on yet, so nothing counts as verified."
      : ex.status === "possible_match" ? "A name on an exclusion list may match. A person needs to check it before going further." : "Checks saved.", { registry, exclusion: ex.status, demo });
  });
}

const Manual = z.object({
  candidateId: uuid,
  kind: z.enum(CREDENTIAL_KINDS),
  status: z.enum(["verified", "expired", "not_found"]),
  state: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/).optional().nullable(),
  expiresOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
  note: z.string().trim().min(5, "Say where you checked it, like the state board's website").max(500),
  proofUrl: z.string().url().max(500).refine((u) => u.startsWith("https://"), "Use an https link").optional().nullable(),
}).strict();

/**
 * Records a check a person made themselves (a state board's website, a certificate they saw), with a note and an
 * optional link. Used for licences no live source covers yet (Nursys and state boards come with H4's browser worker).
 */
export function recordManualCredential(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return as(actor, "hiring.manage", async (q, tenantId) => {
    const p = Manual.safeParse(input);
    if (!p.success) return fail(...Object.values(firstIssue(p.error)) as [string, string?]);
    const c = (await q.query<{ erased_at: Date | null }>("select erased_at from hiring.candidates where id = $1", [p.data.candidateId])).rows[0];
    if (!c || c.erased_at) return fail("That candidate wasn't found.");
    if (p.data.kind === "exclusion") return fail("Exclusion lists are checked automatically, so the proof is always the lists' own answer.", "kind");
    await storeCheck(q, { tenantId, candidateId: p.data.candidateId, kind: p.data.kind, status: p.data.status, state: p.data.state, expiresOn: p.data.expiresOn,
      label: "Checked by a person", by: actor.userId, proof: { note: p.data.note, url: p.data.proofUrl ?? null } });
    await reevaluateOpen(q, p.data.candidateId, actor.userId);
    await audit(q, { action: "hiring.credential_recorded", targetType: "hiring_candidate", targetId: p.data.candidateId, ...meta4(meta), metadata: { kind: p.data.kind, status: p.data.status } });
    return done("Check saved.", undefined);
  });
}

// ---------- Human review ----------

const Decide = z.object({
  applicationId: uuid,
  decision: z.enum(["advance", "reject"]),
  reason: z.string().trim().max(1000).optional().nullable(),
}).strict();

/**
 * A person advances or rejects a candidate. Rejecting always needs a reason of at least 10 characters, recorded under
 * the deciding person's name (the database refuses it otherwise). Advancing is allowed from review or borderline only,
 * so a failed rule can't be skipped without first fixing the facts.
 */
export function decideApplication(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ stage: "advanced" | "rejected" }>> {
  return as(actor, "hiring.review", async (q, tenantId) => {
    const p = Decide.safeParse(input);
    if (!p.success) return fail("Choose advance or reject.");
    const reason = p.data.reason?.trim() ?? "";
    if (p.data.decision === "reject" && reason.length < 10) return fail("Say why in a sentence. The candidate's record keeps the reason.", "reason");
    const a = (await q.query<{ candidate_id: string; stage: string }>("select candidate_id, stage from hiring.applications where id = $1 for update", [p.data.applicationId])).rows[0];
    if (!a) return fail("That application wasn't found.");
    if (["advanced", "rejected", "withdrawn"].includes(a.stage)) return fail("This candidate has already been decided.");
    if (p.data.decision === "advance" && !["review", "borderline"].includes(a.stage))
      return fail(a.stage === "recommend_reject" ? "A rule isn't met. Fix the facts (for example a new credential check) before advancing." : "Finish the screen and checks before advancing.");
    const stage = p.data.decision === "advance" ? "advanced" : "rejected";
    await q.query("update hiring.applications set stage = $2, decided_by = $3, decided_at = now(), decision_reason = $4 where id = $1",
      [p.data.applicationId, stage, actor.userId, reason || null]);
    await timeline(q, { tenantId, candidateId: a.candidate_id, applicationId: p.data.applicationId, kind: stage, detail: { from: a.stage }, actor: actor.userId });
    await audit(q, { action: `hiring.candidate_${stage}`, targetType: "hiring_application", targetId: p.data.applicationId, reason: reason || undefined, ...meta4(meta), metadata: { from: a.stage } });
    await publish(q, { type: "hiring.review_decided", payload: { applicationId: p.data.applicationId, decision: stage } });
    return done(stage === "advanced" ? "Advanced." : "Rejected, with your reason saved.", { stage });
  });
}

/** One row of the review list. */
export type ShortlistRow = { applicationId: string; candidateId: string; name: string; role: string; stage: string; score: number | null; reasons: string[]; updatedAt: Date };
const STAGE_ORDER = ["review", "borderline", "recommend_reject", "incomplete", "new"];

/** Open applications ranked for a person: ready to advance first, then borderline, then recommended rejections, then unfinished. */
export function shortlist(actor: Actor): Promise<Result<ShortlistRow[]>> {
  return as(actor, "hiring.review", async (q) => {
    const rows = (await q.query<{ id: string; candidate_id: string; full_name: string; role: string; stage: string; score: string | null; evaluation: Evaluation | null; updated_at: Date }>(
      `select a.id, a.candidate_id, c.full_name, t.name role, a.stage, a.score, a.evaluation, a.updated_at from hiring.applications a
       join hiring.candidates c on c.id = a.candidate_id join hiring.template_versions v on v.id = a.template_version_id join hiring.templates t on t.id = v.template_id
       where a.stage not in ('advanced','rejected','withdrawn') limit 500`)).rows;
    const out = rows.map((r) => ({ applicationId: r.id, candidateId: r.candidate_id, name: r.full_name, role: r.role, stage: r.stage,
      score: r.score === null ? null : Number(r.score), reasons: r.evaluation?.reasons ?? [], updatedAt: r.updated_at }))
      .sort((x, y) => STAGE_ORDER.indexOf(x.stage) - STAGE_ORDER.indexOf(y.stage) || (y.score ?? -1) - (x.score ?? -1) || x.updatedAt.getTime() - y.updatedAt.getTime());
    return done("Done", out);
  });
}

/** Everything about one candidate: details, applications, checks with proof, and the timeline (newest first). */
export function candidateRecord(actor: Actor, candidateId: string) {
  return as(actor, "hiring.manage", async (q) => {
    if (!uuid.safeParse(candidateId).success) return fail("That candidate wasn't found.");
    const c = (await q.query("select id, full_name, email, phone, npi, state, source, created_at, erased_at from hiring.candidates where id = $1", [candidateId])).rows[0];
    if (!c) return fail("That candidate wasn't found.");
    const [apps, checks, events] = [
      (await q.query("select id, template_version_id, stage, score, evaluation, decided_by, decided_at, decision_reason, created_at from hiring.applications where candidate_id = $1 order by created_at desc", [candidateId])).rows,
      (await q.query("select kind, status, state, expires_on, source_label, proof, checked_at from hiring.credential_checks where candidate_id = $1 order by checked_at desc", [candidateId])).rows,
      (await q.query("select kind, detail, actor_user_id, at from hiring.timeline where candidate_id = $1 order by at desc, id desc limit 200", [candidateId])).rows,
    ];
    return done("Done", { candidate: c, applications: apps, checks, timeline: events });
  });
}

// ---------- Fairness ----------

/**
 * Records a candidate's voluntary self-identification for one application, from the candidate's own form (arrives with
 * the candidate experience). Runs as the system for that business: no person in the business submits it for them, and
 * the app can never read it back row by row. An empty answer is "Not given".
 */
export async function recordSelfId(tenantId: string, input: { applicationId: string; group: string | null }): Promise<Result> {
  const p = z.object({ applicationId: uuid, group: z.string().trim().max(60).nullable() }).strict().safeParse(input);
  if (!p.success) return fail("That answer couldn't be saved.");
  return withSystem(tenantId, async (q) => {
    const saved = (await q.query<{ ok: boolean }>("select hiring.record_self_id($1, $2) ok", [p.data.applicationId, p.data.group || "Not given"])).rows[0]?.ok;
    return saved ? done("Thank you.", undefined) : fail("That application wasn't found.");
  });
}

const FairnessQuery = z.object({
  templateId: uuid, stage: z.enum(["screen", "advance"]),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
}).strict().refine((x) => x.from < x.to, { message: "The start date must be before the end date", path: ["from"] });

async function fairnessData(q: Queryable, f: z.infer<typeof FairnessQuery>) {
  const name = (await q.query<{ name: string }>("select name from hiring.templates where id = $1", [f.templateId])).rows[0]?.name;
  if (!name) return null;
  const rows = (await q.query<{ group_label: string | null; passed: boolean }>("select group_label, passed from hiring.fairness_rows($1, $2, $3::date, ($4::date + 1))",
    [f.templateId, f.stage, f.from, f.to])).rows;
  const rates = passRates(rows.map((r) => ({ group: r.group_label, passed: r.passed })));
  return { name, rates, impact: adverseImpact(rates) };
}

/** Pass rates by self-identified group for one role and stage, with any four-fifths alerts. Small groups are hidden. */
export function fairnessReport(actor: Actor, input: unknown): Promise<Result<{ role: string; rates: GroupRate[]; impact: Impact }>> {
  return as(actor, "hiring.manage", async (q) => {
    const p = FairnessQuery.safeParse(input);
    if (!p.success) return fail(...Object.values(firstIssue(p.error)) as [string, string?]);
    const d = await fairnessData(q, p.data);
    if (!d) return fail("That role wasn't found.");
    return done(d.impact.alerts.length ? "Some groups pass at a noticeably lower rate. Review the questions and rules." : "Done", { role: d.name, rates: d.rates, impact: d.impact });
  });
}

/** The fairness report as a CSV for a bias auditor. Audited, since it leaves the platform. */
export function exportFairnessAudit(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ filename: string; csv: string }>> {
  return as(actor, "hiring.manage", async (q) => {
    const p = FairnessQuery.safeParse(input);
    if (!p.success) return fail(...Object.values(firstIssue(p.error)) as [string, string?]);
    const d = await fairnessData(q, p.data);
    if (!d) return fail("That role wasn't found.");
    const csv = auditCsv({ roleName: d.name, stage: p.data.stage, from: p.data.from, to: p.data.to }, d.rates);
    await audit(q, { action: "hiring.fairness_exported", targetType: "hiring_template", targetId: p.data.templateId, ...meta4(meta), metadata: { stage: p.data.stage, from: p.data.from, to: p.data.to } });
    return done("Export ready.", { filename: `fairness-${p.data.stage}-${p.data.from}-to-${p.data.to}.csv`, csv });
  });
}

// ---------- Erasure ----------

/**
 * Erases a candidate's personal data: name, contact details, NPI, structured answers, credential checks (their proof
 * holds names) and self-identification. What stays is anonymous: stages, scores and the timeline's kinds, which the
 * fairness checks and later the learning loop count.
 */
export function eraseCandidate(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return as(actor, "hiring.manage", async (q, tenantId) => {
    const p = z.object({ candidateId: uuid, confirm: z.literal(true) }).strict().safeParse(input);
    if (!p.success) return fail("Tick that you understand this can't be undone.", "confirm");
    const c = (await q.query<{ erased_at: Date | null }>("select erased_at from hiring.candidates where id = $1 for update", [p.data.candidateId])).rows[0];
    if (!c) return fail("That candidate wasn't found.");
    if (c.erased_at) return done("Already erased.", undefined);
    await q.query("select hiring.erase_self_id($1)", [p.data.candidateId]);
    await q.query("delete from hiring.credential_checks where candidate_id = $1", [p.data.candidateId]);
    await q.query("update hiring.applications set answers = '{}'::jsonb, evaluation = evaluation - 'knockouts' where candidate_id = $1", [p.data.candidateId]);
    await q.query("update hiring.candidates set full_name = 'Erased candidate', email = null, phone = null, npi = null, state = null, erased_at = now() where id = $1", [p.data.candidateId]);
    await timeline(q, { tenantId, candidateId: p.data.candidateId, kind: "erased", actor: actor.userId });
    await audit(q, { action: "hiring.candidate_erased", targetType: "hiring_candidate", targetId: p.data.candidateId, ...meta4(meta) });
    await publish(q, { type: "hiring.candidate_erased", payload: { candidateId: p.data.candidateId } });
    return done("Candidate erased.", undefined);
  });
}
