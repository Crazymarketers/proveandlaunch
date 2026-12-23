/**
 * SQL for the shared research layer's tables (research schema only). Every query names the tenant as well as relying on
 * row-level security, so a missed context can't widen it.
 */
import type { Queryable } from "@/shared/db/client";
import type { PanelPlan } from "./panel-plan";
import type { LocalContext } from "./local";
import type { EvidenceDraft } from "./evidence";
import type { StoredEvidence } from "./personas";
import type { Estimate } from "./repo";
import type { UseCase } from "./use-case";
import type { DiscussionSummary, ReadPost } from "./discussions";
import { PersonaProfileSchema, type Lever, type Persona, type PersonaEvidence, type PersonaFields, type PersonaProfile, type PersonaRecord, type ResearchResult, type Status, type Transcript } from "./types";
import type { Forecast } from "./insights";
import type { Comparison, Prediction } from "./validation";

// ---------- Experiments: steps, estimate and credits ----------

/** Moves an experiment to a status if it's in one of the expected statuses. False if it wasn't. */
export async function setStatus(q: Queryable, tenantId: string, id: string, status: Status, from: Status[]): Promise<boolean> {
  const r = await q.query(`update research.experiments set status = $3, percent = 0, error = null, finished_at = null, updated_at = now(),
    attempt = attempt + case when $3 = 'preparing' then 1 else 0 end
    where tenant_id = $1 and id = $2 and status = any($4::text[])`, [tenantId, id, status, from]);
  return (r.rowCount ?? 0) === 1;
}
/** Marks an experiment failed while preparing, with the reason. */
export async function failPrepare(q: Queryable, tenantId: string, id: string, error: string): Promise<void> {
  await q.query(`update research.experiments set status = 'failed', error = $3, finished_at = now(), updated_at = now()
    where tenant_id = $1 and id = $2 and status = 'preparing'`, [tenantId, id, error]);
}
/** Records what this try's preparation was charged (0 when preparing is free), on top of what earlier ones cost. */
export async function chargePrepareFee(q: Queryable, tenantId: string, id: string, fee: number): Promise<void> {
  await q.query("update research.experiments set prepare_fee = prepare_fee + $3, prepare_fee_try = $3, updated_at = now() where tenant_id = $1 and id = $2", [tenantId, id, fee]);
}
/** Takes this try's fee off again because it didn't finish. Returns how much that was; a second call returns 0. */
export async function takeBackPrepareFee(q: Queryable, tenantId: string, id: string): Promise<number> {
  const r = await q.query<{ fee: number }>(`update research.experiments e set prepare_fee = greatest(0, prepare_fee - x.fee), prepare_fee_try = 0, updated_at = now()
    from (select prepare_fee_try fee from research.experiments where tenant_id = $1 and id = $2 for update) x
    where e.tenant_id = $1 and e.id = $2 and x.fee > 0 returning x.fee`, [tenantId, id]);
  return r.rows[0]?.fee ?? 0;
}
/** Stores (or clears) a run's cost estimate. */
export async function saveEstimate(q: Queryable, tenantId: string, id: string, e: Estimate | null): Promise<void> {
  await q.query("update research.experiments set estimate = $3::jsonb, updated_at = now() where tenant_id = $1 and id = $2", [tenantId, id, e ? JSON.stringify(e) : null]);
}
/** Records the credits held for a run. */
export async function hold(q: Queryable, tenantId: string, id: string, credits: number): Promise<void> {
  await q.query("update research.experiments set credits_held = $3, credits_charged = null, updated_at = now() where tenant_id = $1 and id = $2", [tenantId, id, credits]);
}
/** Settles the hold: what was charged in the end. Returns the credits that were held (0 if already settled). */
export async function settle(q: Queryable, tenantId: string, id: string, charged: number): Promise<number> {
  const r = await q.query<{ held: number }>(`update research.experiments e set credits_held = 0, credits_charged = least($3, x.held), updated_at = now()
    from (select credits_held held from research.experiments where tenant_id = $1 and id = $2 for update) x
    where e.tenant_id = $1 and e.id = $2 and x.held > 0 returning x.held`, [tenantId, id, charged]);
  return r.rows[0]?.held ?? 0;
}

/** Other complete experiments of the same study (or, without a study, with the same brief), newest first. */
export async function studyPeers(q: Queryable, tenantId: string, id: string): Promise<{ id: string; modelType: string; result: ResearchResult }[]> {
  return (await q.query<{ id: string; model_type: string; result: ResearchResult }>(`select o.id, o.model_type, o.result from research.experiments e
    join research.experiments o on o.tenant_id = e.tenant_id and o.id <> e.id and o.status = 'complete'
      and ((e.study_id is not null and o.study_id = e.study_id) or (e.study_id is null and o.study_id is null and md5(o.brief) = md5(e.brief)))
    where e.tenant_id = $1 and e.id = $2 order by o.finished_at desc limit 10`, [tenantId, id])).rows.map((r) => ({ id: r.id, modelType: r.model_type, result: r.result }));
}

// ---------- Evidence ----------

/** Replaces an experiment's evidence with a fresh set, numbered E1, E2... */
export async function replaceEvidence(q: Queryable, tenantId: string, experimentId: string, items: EvidenceDraft[]): Promise<void> {
  await q.query("delete from research.evidence where tenant_id = $1 and experiment_id = $2", [tenantId, experimentId]);
  if (!items.length) return;
  await q.query(`insert into research.evidence(tenant_id, experiment_id, ref, source, kind, title, url, snippet, published_at)
    select $1, $2, 'E' || x.n, x.source, x.kind, x.title, x.url, x.snippet, x.published_at
    from jsonb_to_recordset($3::jsonb) as x(n int, source text, kind text, title text, url text, snippet text, published_at date)`,
  [tenantId, experimentId, JSON.stringify(items.map((x, i) => ({ n: i + 1, source: x.source, kind: x.kind, title: x.title, url: x.url, snippet: x.snippet, published_at: x.publishedAt })))]);
}
/** An experiment's evidence in order. */
export async function evidenceFor(q: Queryable, tenantId: string, experimentId: string): Promise<(StoredEvidence & { retrievedAt: string })[]> {
  return (await q.query<{ ref: string; source: string; kind: StoredEvidence["kind"]; title: string; url: string | null; published_at: string | null; snippet: string; retrieved_at: Date }>(
    `select ref, source, kind, title, url, to_char(published_at, 'YYYY-MM-DD') published_at, snippet, retrieved_at from research.evidence
     where tenant_id = $1 and experiment_id = $2 order by substr(ref, 2)::int`, [tenantId, experimentId])).rows
    .map((r) => ({ ref: r.ref, source: r.source, kind: r.kind, title: r.title, url: r.url, publishedAt: r.published_at, snippet: r.snippet, retrievedAt: r.retrieved_at.toISOString() }));
}

// ---------- Personas ----------

type PersonaDb = { id: string; segment: string; label: string; role: string; demographics: PersonaFields["demographics"]; income: string; needs: string[]; habits: string[];
  objections: string[]; profile: Partial<PersonaProfile> | null; evidence: PersonaEvidence[]; origin: Persona["origin"]; status: Persona["status"]; grounding_version: number; created_at: Date; updated_at: Date };
const toPersona = (r: PersonaDb): Persona => ({ id: r.id, segment: r.segment, label: r.label, role: r.role, demographics: r.demographics, income: r.income, needs: r.needs,
  habits: r.habits, objections: r.objections, profile: PersonaProfileSchema.parse(r.profile ?? {}), evidence: r.evidence, origin: r.origin, status: r.status, groundingVersion: r.grounding_version, createdAt: r.created_at, updatedAt: r.updated_at });

/** Stores a new persona and returns its id. */
export async function insertPersona(q: Queryable, tenantId: string, p: PersonaFields & { evidence: PersonaEvidence[]; origin: Persona["origin"]; groundingVersion?: number; createdBy: string | null }): Promise<string> {
  return (await q.query<{ id: string }>(`insert into research.personas(tenant_id, segment, label, role, demographics, income, needs, habits, objections, evidence, origin, grounding_version, created_by, profile)
    values ($1,$2,$3,$4,$5::jsonb,$6,$7::jsonb,$8::jsonb,$9::jsonb,$10::jsonb,$11,$12,$13,$14::jsonb) returning id`,
  [tenantId, p.segment, p.label, p.role, JSON.stringify(p.demographics), p.income, JSON.stringify(p.needs), JSON.stringify(p.habits), JSON.stringify(p.objections),
    JSON.stringify(p.evidence), p.origin, p.groundingVersion ?? 0, p.createdBy, JSON.stringify(p.profile ?? {})])).rows[0].id;
}
/** Updates a persona's fields. */
export async function updatePersona(q: Queryable, tenantId: string, id: string, p: Partial<PersonaFields> & { evidence?: PersonaEvidence[]; origin?: Persona["origin"]; groundingVersion?: number }): Promise<void> {
  const cur = await getPersona(q, tenantId, id);
  if (!cur) return;
  const n = { ...cur, ...p };
  await q.query(`update research.personas set label = $3, role = $4, demographics = $5::jsonb, income = $6, needs = $7::jsonb, habits = $8::jsonb, objections = $9::jsonb,
    evidence = $10::jsonb, origin = $11, grounding_version = $12, profile = $13::jsonb, updated_at = now() where tenant_id = $1 and id = $2`,
  [tenantId, id, n.label, n.role, JSON.stringify(n.demographics), n.income, JSON.stringify(n.needs), JSON.stringify(n.habits), JSON.stringify(n.objections),
    JSON.stringify(n.evidence), n.origin, n.groundingVersion, JSON.stringify(n.profile ?? {})]);
}
/** One persona, or null. */
export async function getPersona(q: Queryable, tenantId: string, id: string): Promise<Persona | null> {
  const r = await q.query<PersonaDb>("select * from research.personas where tenant_id = $1 and id = $2", [tenantId, id]);
  return r.rows[0] ? toPersona(r.rows[0]) : null;
}
/** Several personas by id, in one query: a focus group can hold hundreds, and one query each made its page slow. */
export async function personasById(q: Queryable, tenantId: string, ids: string[]): Promise<Map<string, Persona>> {
  if (!ids.length) return new Map();
  const r = await q.query<PersonaDb>("select * from research.personas where tenant_id = $1 and id = any($2::uuid[])", [tenantId, ids]);
  return new Map(r.rows.map((x) => [x.id, toPersona(x)]));
}
/** Active personas, optionally for one segment. */
export async function activePersonas(q: Queryable, tenantId: string, segment?: string): Promise<Persona[]> {
  return (await q.query<PersonaDb>(`select * from research.personas where tenant_id = $1 and status = 'active' and ($2::text is null or lower(segment) = lower($2))
    order by created_at, id limit 500`, [tenantId, segment ?? null])).rows.map(toPersona);
}
/** Archives a persona. False if it wasn't active. */
export async function archivePersona(q: Queryable, tenantId: string, id: string): Promise<boolean> {
  return ((await q.query("update research.personas set status = 'archived', updated_at = now() where tenant_id = $1 and id = $2 and status = 'active'", [tenantId, id])).rowCount ?? 0) === 1;
}

// ---------- Focus groups ----------

/** A stored focus group: status, the approved snapshot and its members. */
export type FocusGroupRow = { id: string; experimentId: string; status: "proposed" | "approved"; snapshot: { groups: { name: string; count: number }[]; personas: (PersonaRecord & { personaId: string })[] } | null;
  approvedBy: string | null; approvedAt: Date | null; members: { personaId: string; groupName: string }[] };

/** An experiment's focus group, optionally locked. */
export async function focusGroup(q: Queryable, tenantId: string, experimentId: string, lock = false): Promise<FocusGroupRow | null> {
  const r = await q.query<{ id: string; experiment_id: string; status: FocusGroupRow["status"]; snapshot: FocusGroupRow["snapshot"]; approved_by: string | null; approved_at: Date | null }>(
    `select id, experiment_id, status, snapshot, approved_by, approved_at from research.focus_groups where tenant_id = $1 and experiment_id = $2${lock ? " for update" : ""}`, [tenantId, experimentId]);
  const g = r.rows[0];
  if (!g) return null;
  const m = await q.query<{ persona_id: string; group_name: string }>(`select m.persona_id, m.group_name from research.focus_group_members m
    join research.personas p on p.id = m.persona_id and p.tenant_id = m.tenant_id
    where m.tenant_id = $1 and m.focus_group_id = $2 order by m.group_name, p.created_at, p.id`, [tenantId, g.id]);
  return { id: g.id, experimentId: g.experiment_id, status: g.status, snapshot: g.snapshot, approvedBy: g.approved_by, approvedAt: g.approved_at,
    members: m.rows.map((x) => ({ personaId: x.persona_id, groupName: x.group_name })) };
}
/** A new proposal: replaces any earlier group for this experiment. */
export async function proposeFocusGroup(q: Queryable, tenantId: string, experimentId: string, members: { personaId: string; groupName: string }[]): Promise<string> {
  const id = (await q.query<{ id: string }>(`insert into research.focus_groups(tenant_id, experiment_id) values ($1,$2)
    on conflict (experiment_id) do update set status = 'proposed', snapshot = null, approved_by = null, approved_at = null, updated_at = now() returning id`, [tenantId, experimentId])).rows[0].id;
  await q.query("delete from research.focus_group_members where tenant_id = $1 and focus_group_id = $2", [tenantId, id]);
  const people = [...new Map(members.map((m) => [m.personaId, m.groupName]))]; // a person once, in the last group named
  // One statement for the whole group: a Market test can bring hundreds of people.
  await q.query(`insert into research.focus_group_members(tenant_id, focus_group_id, persona_id, group_name)
    select $1, $2, p, g from unnest($3::uuid[], $4::text[]) as m(p, g)
    on conflict (focus_group_id, persona_id) do update set group_name = excluded.group_name`,
  [tenantId, id, people.map(([p]) => p), people.map(([, g]) => g)]);
  return id;
}
/** Adds a persona to a focus group. */
export async function addMember(q: Queryable, tenantId: string, focusGroupId: string, personaId: string, groupName: string): Promise<void> {
  await q.query(`insert into research.focus_group_members(tenant_id, focus_group_id, persona_id, group_name) values ($1,$2,$3,$4)
    on conflict (focus_group_id, persona_id) do update set group_name = excluded.group_name`, [tenantId, focusGroupId, personaId, groupName]);
}
/** Removes a persona from a focus group. */
export async function removeMember(q: Queryable, tenantId: string, focusGroupId: string, personaId: string): Promise<boolean> {
  return ((await q.query("delete from research.focus_group_members where tenant_id = $1 and focus_group_id = $2 and persona_id = $3", [tenantId, focusGroupId, personaId])).rowCount ?? 0) === 1;
}
/** Any change after approval sends the group back for approval. */
export async function unapprove(q: Queryable, tenantId: string, focusGroupId: string): Promise<void> {
  await q.query(`update research.focus_groups set status = 'proposed', snapshot = null, approved_by = null, approved_at = null, updated_at = now()
    where tenant_id = $1 and id = $2`, [tenantId, focusGroupId]);
}
/** Approves a focus group and freezes its snapshot. */
export async function approve(q: Queryable, tenantId: string, focusGroupId: string, userId: string, snapshot: NonNullable<FocusGroupRow["snapshot"]>): Promise<void> {
  await q.query(`update research.focus_groups set status = 'approved', snapshot = $3::jsonb, approved_by = $4, approved_at = now(), updated_at = now()
    where tenant_id = $1 and id = $2`, [tenantId, focusGroupId, JSON.stringify(snapshot), userId]);
}
/** Focus groups (not yet run) that include a persona: an edit to it sends them back for approval. */
export async function groupsWithPersona(q: Queryable, tenantId: string, personaId: string): Promise<string[]> {
  return (await q.query<{ id: string }>(`select g.id from research.focus_groups g join research.focus_group_members m on m.focus_group_id = g.id and m.tenant_id = g.tenant_id
    join research.experiments e on e.id = g.experiment_id and e.tenant_id = g.tenant_id
    where g.tenant_id = $1 and m.persona_id = $2 and e.status in ('awaiting_approval')`, [tenantId, personaId])).rows.map((r) => r.id);
}

// ---------- Grounding (Learning feedback) ----------

/** Real language from the business's results that a model is grounded with. */
export type Grounding = { modelType: string; segment: string; phrases: { text: string; category: string; share: number }[]; version: number };
/** Stores grounding phrases for a model and segment, bumping the version. */
export async function upsertGrounding(q: Queryable, tenantId: string, g: Omit<Grounding, "version">, version?: number): Promise<number> {
  return (await q.query<{ version: number }>(`insert into research.grounding(tenant_id, model_type, segment, phrases, version) values ($1,$2,$3,$4::jsonb, coalesce($5, 1))
    on conflict (tenant_id, model_type, segment) do update set phrases = excluded.phrases,
      version = greatest(research.grounding.version + 1, coalesce($5, 0)), updated_at = now()
    returning version`, [tenantId, g.modelType, g.segment, JSON.stringify(g.phrases), version ?? null])).rows[0].version;
}
/** Grounding phrases for a model. */
export async function groundingFor(q: Queryable, tenantId: string, modelType: string): Promise<Grounding[]> {
  return (await q.query<{ model_type: string; segment: string; phrases: Grounding["phrases"]; version: number }>(
    "select model_type, segment, phrases, version from research.grounding where tenant_id = $1 and model_type = $2 order by segment", [tenantId, modelType])).rows
    .map((r) => ({ modelType: r.model_type, segment: r.segment, phrases: r.phrases, version: r.version }));
}

// ---------- Transcripts, predictions, validations ----------

/** Stores an experiment's transcript. */
export async function saveTranscript(q: Queryable, tenantId: string, experimentId: string, t: Transcript): Promise<void> {
  await q.query(`insert into research.transcripts(tenant_id, experiment_id, transcript) values ($1,$2,$3::jsonb)
    on conflict (experiment_id) do nothing`, [tenantId, experimentId, JSON.stringify(t)]);
}
/** An experiment's transcript, or null. */
export async function transcriptFor(q: Queryable, tenantId: string, experimentId: string): Promise<Transcript | null> {
  return (await q.query<{ transcript: Transcript }>("select transcript from research.transcripts where tenant_id = $1 and experiment_id = $2", [tenantId, experimentId])).rows[0]?.transcript ?? null;
}
/** Records an experiment's prediction once; it is never changed. */
export async function savePrediction(q: Queryable, tenantId: string, experimentId: string, p: Prediction): Promise<string> {
  // A prediction is a record: saved once, never changed.
  await q.query(`insert into research.predictions(tenant_id, experiment_id, model_type, prediction) values ($1,$2,$3,$4::jsonb)
    on conflict (experiment_id) do nothing`, [tenantId, experimentId, p.modelType, JSON.stringify(p)]);
  return (await q.query<{ id: string }>("select id from research.predictions where tenant_id = $1 and experiment_id = $2", [tenantId, experimentId])).rows[0].id;
}
/** The recorded prediction for an experiment in the current business. */
export async function predictionRow(q: Queryable, experimentId: string): Promise<{ id: string; prediction: Prediction } | null> {
  return (await q.query<{ id: string; prediction: Prediction }>("select id, prediction from research.predictions where experiment_id = $1 and tenant_id = app.current_tenant()",
    [experimentId])).rows[0] ?? null;
}
/** Stores comparisons between two experiments. */
export async function saveValidations(q: Queryable, tenantId: string, experimentId: string, otherId: string, rows: Comparison[]): Promise<void> {
  if (!rows.length) return;
  await q.query(`insert into research.validations(tenant_id, experiment_id, other_experiment_id, dimension, subject, value, other_value, verdict)
    select $1, $2, $3, x.dimension, left(x.subject, 300), x.value, x.other_value, x.verdict
    from jsonb_to_recordset($4::jsonb) as x(dimension text, subject text, value numeric, other_value numeric, verdict text)`,
  [tenantId, experimentId, otherId, JSON.stringify(rows.map((r) => ({ dimension: r.dimension, subject: r.subject, value: r.value, other_value: r.otherValue, verdict: r.verdict })))]);
}
/** One comparison with another experiment. */
export type ValidationRow = { otherExperimentId: string; otherModelType: string; dimension: string; subject: string; value: number; otherValue: number; verdict: "agree" | "conflict" };
/** Comparisons involving an experiment, from its point of view. */
export async function validationsFor(q: Queryable, tenantId: string, experimentId: string): Promise<ValidationRow[]> {
  return (await q.query<{ other: string; model_type: string; dimension: string; subject: string; value: string; other_value: string; verdict: "agree" | "conflict"; flip: boolean }>(
    `select case when v.experiment_id = $2 then v.other_experiment_id else v.experiment_id end other, o.model_type, v.dimension, v.subject,
       case when v.experiment_id = $2 then v.value else v.other_value end value, case when v.experiment_id = $2 then v.other_value else v.value end other_value, v.verdict
     from research.validations v join research.experiments o on o.tenant_id = v.tenant_id
       and o.id = case when v.experiment_id = $2 then v.other_experiment_id else v.experiment_id end
     where v.tenant_id = $1 and (v.experiment_id = $2 or v.other_experiment_id = $2) order by v.verdict desc, v.dimension, v.subject limit 200`, [tenantId, experimentId])).rows
    .map((r) => ({ otherExperimentId: r.other, otherModelType: r.model_type, dimension: r.dimension, subject: r.subject, value: Number(r.value), otherValue: Number(r.other_value), verdict: r.verdict }));
}

// ---------- Live activity while a focus group is built ----------

/** The steps of the live preparation log, in the order they run. */
export type PrepareStep = "start" | "evidence" | "understand" | "listen" | "local" | "plan" | "personas" | "ready";
/** One line of the live preparation log. */
export type PrepareLine = { at: Date; step: PrepareStep; text: string; done: number | null; total: number | null };
/** Most lines kept per experiment: a long log is cut from the start. */
export const PREPARE_LOG_MAX = 60;

/** Longest line the preparation log's table accepts (migration 0080). */
const LOG_TEXT_MAX = 200;
/** Fits a line into the log: a long one ends at a whole word with "…", so nobody reads a sentence cut off mid-word. */
export function logText(text: string): string {
  if (text.length <= LOG_TEXT_MAX) return text;
  const room = text.slice(0, LOG_TEXT_MAX), end = room.search(/[\s,;:]+\S*$/);
  return `${end > 0 ? room.slice(0, end) : room.slice(0, LOG_TEXT_MAX - 1)}…`;
}

/** Adds a line to an experiment's preparation log (text already in the business's own words, fitted by `logText`). */
export async function addPrepareLine(q: Queryable, tenantId: string, experimentId: string, l: { step: PrepareStep; text: string; done?: number; total?: number }): Promise<void> {
  await q.query("insert into research.prepare_log(tenant_id, experiment_id, step, text, done, total) values ($1, $2, $3, $4, $5, $6)",
    [tenantId, experimentId, l.step, logText(l.text), l.done ?? null, l.total ?? null]);
}
/** Clears an experiment's preparation log (a new preparation starts afresh). */
export async function clearPrepareLog(q: Queryable, tenantId: string, experimentId: string): Promise<void> {
  await q.query("delete from research.prepare_log where tenant_id = $1 and experiment_id = $2", [tenantId, experimentId]);
}
/** The latest lines of an experiment's preparation log, oldest first. */
export async function prepareLog(q: Queryable, tenantId: string, experimentId: string): Promise<PrepareLine[]> {
  const r = await q.query<{ at: Date; step: PrepareStep; text: string; done: number | null; total: number | null }>(
    `select at, step, text, done, total from (select id, at, step, text, done, total from research.prepare_log
       where tenant_id = $1 and experiment_id = $2 order by id desc limit $3) x order by id`, [tenantId, experimentId, PREPARE_LOG_MAX]);
  return r.rows;
}

// ---------- What we understood about the business ----------

/** Stores what we understood about the business for an experiment (use-case.ts, checked before it gets here). */
export async function setUseCase(q: Queryable, tenantId: string, id: string, u: UseCase): Promise<void> {
  await q.query("update research.experiments set use_case = $3::jsonb, updated_at = now() where tenant_id = $1 and id = $2", [tenantId, id, JSON.stringify(u)]);
}
/** What we understood about the business for an experiment, or null before it has been prepared. */
export async function storedUseCase(q: Queryable, tenantId: string, id: string): Promise<UseCase | null> {
  const r = await q.query<{ use_case: UseCase | null }>("select use_case from research.experiments where tenant_id = $1 and id = $2", [tenantId, id]);
  return r.rows[0]?.use_case ?? null;
}

// ---------- What people are saying ----------

/** Replaces an experiment's collected posts (each with its voice index, or null when it fits no voice). */
export async function replaceDiscussion(q: Queryable, tenantId: string, experimentId: string, posts: ReadPost[], voiceOf: (i: number) => number | null, country: string | null): Promise<void> {
  await q.query("delete from research.discussion_items where tenant_id = $1 and experiment_id = $2", [tenantId, experimentId]);
  if (!posts.length) return;
  await q.query(`insert into research.discussion_items(tenant_id, experiment_id, place, url, published_at, text, stance, themes, speaker, voice, country)
    select $1, $2, x.place, x.url, x.published_at, x.text, x.stance, x.themes, x.speaker, x.voice, $4
    from jsonb_to_recordset($3::jsonb) as x(n int, place text, url text, published_at date, text text, stance text, themes text[], speaker jsonb, voice smallint)
    order by x.n`,
  [tenantId, experimentId, JSON.stringify(posts.map((p, i) => ({ n: i, place: p.place, url: p.url, published_at: p.publishedAt, text: p.text, stance: p.stance, themes: p.themes, speaker: p.speaker, voice: voiceOf(i) }))), country]);
}
/** Stores the summary of what people are saying for an experiment. */
export async function setDiscussion(q: Queryable, tenantId: string, id: string, d: DiscussionSummary): Promise<void> {
  await q.query("update research.experiments set discussion = $3::jsonb, updated_at = now() where tenant_id = $1 and id = $2", [tenantId, id, JSON.stringify(d)]);
}
/** Saves the planned focus group mix and the local news read for an experiment (migration 0081). */
export async function setPlanAndLocal(q: Queryable, tenantId: string, id: string, plan: PanelPlan, local: LocalContext | null): Promise<void> {
  await q.query("update research.experiments set panel_plan = $3::jsonb, local_context = $4::jsonb, updated_at = now() where tenant_id = $1 and id = $2",
    [tenantId, id, JSON.stringify(plan), local ? JSON.stringify(local) : null]);
}
/** The planned mix and the local news for an experiment (nulls before it has been prepared, or for older experiments). */
export async function storedPlanAndLocal(q: Queryable, tenantId: string, id: string): Promise<{ plan: PanelPlan | null; local: LocalContext | null }> {
  const r = await q.query<{ panel_plan: PanelPlan | null; local_context: LocalContext | null }>("select panel_plan, local_context from research.experiments where tenant_id = $1 and id = $2", [tenantId, id]);
  return { plan: r.rows[0]?.panel_plan ?? null, local: r.rows[0]?.local_context ?? null };
}
/** The summary of what people are saying for an experiment, or null. */
export async function storedDiscussion(q: Queryable, tenantId: string, id: string): Promise<DiscussionSummary | null> {
  return (await q.query<{ discussion: DiscussionSummary | null }>("select discussion from research.experiments where tenant_id = $1 and id = $2", [tenantId, id])).rows[0]?.discussion ?? null;
}
/** Quotes for each voice of an experiment (the most telling first), while the posts last. */
export async function voiceQuotes(q: Queryable, tenantId: string, experimentId: string, perVoice = 3): Promise<Map<number, { text: string; url: string; place: string; publishedAt: string | null }[]>> {
  const r = await q.query<{ voice: number; text: string; url: string; place: string; published_at: string | null }>(`select voice, text, url, place, to_char(published_at, 'YYYY-MM-DD') published_at from (
      select *, row_number() over (partition by voice order by (speaker->>'role') is null, char_length(text) desc) rn
      from research.discussion_items where tenant_id = $1 and experiment_id = $2 and voice is not null and expires_at > now()) x
    where rn <= $3 order by voice, rn`, [tenantId, experimentId, perVoice]);
  const m = new Map<number, { text: string; url: string; place: string; publishedAt: string | null }[]>();
  for (const x of r.rows) m.set(x.voice, [...(m.get(x.voice) ?? []), { text: x.text, url: x.url, place: x.place, publishedAt: x.published_at }]);
  return m;
}
/** Platform only: deletes raw posts past their keep-until date. Returns how many. */
export async function purgeExpiredDiscussion(q: Queryable): Promise<number> {
  return (await q.query("delete from research.discussion_items where expires_at <= now()")).rowCount ?? 0;
}

// ---------- Reruns with an improvement (reruns.ts) ----------

/** One suggested rerun with its forecast. */
export type RerunRow = {
  id: string; baseId: string; rank: number; lever: Lever | null; change: string; proposal: string | null; groupChoice: "same" | "new" | "saved"; groupFrom: string | null;
  forecast: Forecast; credits: number; status: "requested" | "started" | "declined"; experimentId: string | null; requestedBy: string; decidedBy: string | null; createdAt: Date;
};
const toRerun = (x: Record<string, unknown>): RerunRow => ({ id: x.id as string, baseId: x.base_id as string, rank: x.rank as number, lever: (x.lever as Lever | null) ?? null,
  change: x.change as string, proposal: (x.proposal as string | null) ?? null, groupChoice: x.group_choice as RerunRow["groupChoice"], groupFrom: (x.group_from as string | null) ?? null,
  forecast: x.forecast as Forecast, credits: x.credits as number, status: x.status as RerunRow["status"], experimentId: (x.experiment_id as string | null) ?? null,
  requestedBy: x.requested_by as string, decidedBy: (x.decided_by as string | null) ?? null, createdAt: x.created_at as Date });
/** Records a rerun (requested, or started with its run). */
export async function insertRerun(q: Queryable, tenantId: string, r: Omit<RerunRow, "id" | "createdAt" | "decidedBy"> & { decidedBy?: string | null }): Promise<string> {
  return (await q.query<{ id: string }>(`insert into research.reruns(tenant_id, base_id, rank, lever, change, proposal, group_choice, group_from, forecast, credits, status, experiment_id, requested_by, decided_by, decided_at)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14, case when $14::uuid is null then null else now() end) returning id`,
    [tenantId, r.baseId, r.rank, r.lever, r.change, r.proposal, r.groupChoice, r.groupFrom, JSON.stringify(r.forecast), r.credits, r.status, r.experimentId, r.requestedBy, r.decidedBy ?? null])).rows[0].id;
}
/** Reruns of one experiment, oldest first. */
export async function rerunsOf(q: Queryable, tenantId: string, baseId: string): Promise<RerunRow[]> {
  return (await q.query("select * from research.reruns where tenant_id = $1 and base_id = $2 order by created_at, rank", [tenantId, baseId])).rows.map(toRerun);
}
/** One rerun, optionally locked. */
export async function getRerun(q: Queryable, tenantId: string, id: string, lock = false): Promise<RerunRow | null> {
  const r = await q.query(`select * from research.reruns where tenant_id = $1 and id = $2${lock ? " for update" : ""}`, [tenantId, id]);
  return r.rows[0] ? toRerun(r.rows[0]) : null;
}
/** Starts or declines a requested rerun. */
export async function decideRerun(q: Queryable, tenantId: string, id: string, f: { status: "started" | "declined"; decidedBy: string; experimentId?: string; credits?: number }): Promise<void> {
  await q.query(`update research.reruns set status = $3, decided_by = $4, decided_at = now(), experiment_id = coalesce($5, experiment_id), credits = coalesce($6, credits)
    where tenant_id = $1 and id = $2 and status = 'requested'`, [tenantId, id, f.status, f.decidedBy, f.experimentId ?? null, f.credits ?? null]);
}
/** Every started rerun of the business whose run finished: its estimate and the run's result, for calibration. */
export async function finishedReruns(q: Queryable, tenantId: string, limit = 50): Promise<{ forecast: Forecast; result: ResearchResult }[]> {
  return (await q.query<{ forecast: Forecast; result: ResearchResult }>(`select r.forecast, e.result from research.reruns r
    join research.experiments e on e.id = r.experiment_id and e.tenant_id = r.tenant_id
    where r.tenant_id = $1 and r.status = 'started' and e.status = 'complete' and e.result is not null order by r.created_at desc limit $2`, [tenantId, limit])).rows;
}
/** Other experiments of this business with an approved focus group, for "another saved focus group". Newest first. */
export async function savedGroups(q: Queryable, tenantId: string, modelType: string, exceptId: string, limit = 10): Promise<{ experimentId: string; brief: string; people: number; approvedAt: Date }[]> {
  return (await q.query<{ experiment_id: string; brief: string; people: number; approved_at: Date }>(`select g.experiment_id, e.brief, jsonb_array_length(g.snapshot->'personas') people, g.approved_at
    from research.focus_groups g join research.experiments e on e.id = g.experiment_id and e.tenant_id = g.tenant_id
    where g.tenant_id = $1 and g.status = 'approved' and g.snapshot is not null and e.model_type = $2 and g.experiment_id <> $3 and e.parent_id is null
    order by g.approved_at desc limit $4`, [tenantId, modelType, exceptId, limit])).rows.map((x) => ({ experimentId: x.experiment_id, brief: x.brief, people: x.people, approvedAt: x.approved_at }));
}
