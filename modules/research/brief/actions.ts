import "server-only";
import { z } from "zod";
import type { Actor } from "@/modules/identity/permissions";
import { assertWritable } from "@/modules/billing/standing";
import { audit } from "@/shared/security/audit";
import { mediaBelongs } from "../media/store";
import { mediaConf } from "../media/client";
import { ok, refuse, tx, type Ctx, type Result } from "../tx";
import { BRIEF_FIELDS, FIELD_LABELS, checkFieldValue, prefillFromBrief, type BriefField, type BriefValues, type Suggestion } from "./fields";

/**
 * The smart brief: a business describes itself (typed, or spoken turns), gives its website, audience and files, and
 * gets suggestions for everything research needs, each labelled with where it came from. Owners, marketing leads and
 * marketing members (research.workspace) write, talk through and edit a brief; salespeople can't see it. Focus group
 * approval stays where it is (owners and leads), so a brief only ever fills in forms.
 *
 * The business's words are kept in its own rows (RLS) and never copied into the audit log or events: audit rows say
 * what happened and to which field, not what was written.
 */

type Meta = { ip: string; userAgent: string };
const writable = (c: Ctx) => assertWritable(c.q, c.tenantId, c.actor.role === "owner" ? "owner" : "team");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_TURNS = 20;
const MAX_SUGGESTING = 3;

const opt = (max: number, what: string) => z.string().trim().max(max, `${what} can be up to ${max} characters`).transform((s) => s || null).nullish();
const Basics = z.object({
  description: z.string().trim().min(10, "Tell us a little more about what you do").max(6000, "Up to 6,000 characters"),
  url: opt(300, "The website address").refine((u) => !u || /^https:\/\/[^\s/$.?#@][^\s@]*$/i.test(u), "Use your website's https:// address"),
  audience: opt(1000, "The audience"),
  media: z.array(z.uuid("Upload the file again")).max(5, "Up to 5 files").default([]),
}).strict();

/** A brief as a person sees it: each field's suggestion and kept value, with readable source names. */
export type BriefView = {
  id: string; status: "draft" | "suggesting" | "ready" | "failed"; description: string; url: string | null; audience: string | null; media: string[];
  summary: string; site: { read: boolean; title: string; message: string };
  turns: { n: number; question: string; answer: string | null; spoken: boolean; status: "pending" | "ready" | "refused"; refusal: string | null }[];
  nextQuestions: string[];
  fields: { field: BriefField; label: string; suggested: Suggestion | null; sourceLabels: string[]; kept: { value: unknown; edited: boolean } | null }[];
  createdAt: Date; updatedAt: Date;
};

type Row = {
  id: string; status: BriefView["status"]; description: string; url: string | null; audience: string | null; media: string[]; summary: string;
  suggestions: Record<string, Suggestion>; sources: { id: string; label: string }[]; next_questions: string[]; site: BriefView["site"] | Record<string, never>;
  accepted: Record<string, { value: unknown; by: string; at: string; edited: boolean }>; created_at: Date; updated_at: Date;
};

async function mustGet(c: Ctx, id: string, lock = false): Promise<Row> {
  if (!UUID.test(String(id))) refuse("That brief doesn’t exist.");
  const r = (await c.q.query<Row>(`select id, status, description, url, audience, media, summary, suggestions, sources, next_questions, site, accepted, created_at, updated_at
    from research.briefs where tenant_id = $1 and id = $2${lock ? " for update" : ""}`, [c.tenantId, id])).rows[0];
  if (!r) refuse("That brief doesn’t exist.");
  return r!;
}

/** Kept values, falling back to suggestions: what fills the forms. */
export function valuesOf(r: Pick<Row, "suggestions" | "accepted">): BriefValues {
  const out: Record<string, unknown> = {};
  for (const f of BRIEF_FIELDS) {
    const v = r.accepted[f]?.value ?? r.suggestions[f]?.value;
    if (v !== undefined && v !== null) out[f] = v;
  }
  return out as BriefValues;
}

async function view(c: Ctx, r: Row): Promise<BriefView> {
  const turns = (await c.q.query<{ n: number; question: string; answer: string | null; spoken: boolean; status: "pending" | "ready" | "refused"; refusal: string | null }>(
    "select n, question, answer, spoken, status, refusal from research.brief_turns where tenant_id = $1 and brief_id = $2 order by n", [c.tenantId, r.id])).rows;
  // Source names were written by us (brief/jobs.ts) from what we sent, never by the service.
  const names = new Map(r.sources.map((s) => [s.id, s.label]));
  return {
    id: r.id, status: r.status, description: r.description, url: r.url, audience: r.audience, media: r.media, summary: r.summary,
    site: { read: !!(r.site as BriefView["site"]).read, title: String((r.site as BriefView["site"]).title ?? ""), message: String((r.site as BriefView["site"]).message ?? "") },
    turns, nextQuestions: r.next_questions,
    fields: BRIEF_FIELDS.map((f) => {
      const s = r.suggestions[f] ?? null;
      const k = r.accepted[f];
      return { field: f, label: FIELD_LABELS[f], suggested: s, sourceLabels: s ? s.sources.map((x) => (x === "estimate" ? "Our estimate" : names.get(x) ?? "Your notes")) : [],
        kept: k ? { value: k.value, edited: k.edited } : null };
    }),
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

/** Starts a brief from what the business says it does, and optionally its website, audience and files. */
export function startBrief(actor: Actor, meta: Meta, input: z.input<typeof Basics>): Promise<Result<{ briefId: string }>> {
  return tx(actor, async (c) => {
    const p = Basics.parse(input);
    await writable(c);
    if (!(await mediaBelongs(c.q, c.tenantId, p.media))) refuse("One of the files isn’t available. Upload it again.", "media");
    const id = (await c.q.query<{ id: string }>("insert into research.briefs(tenant_id, created_by, description, url, audience, media) values ($1, $2, $3, $4, $5, $6) returning id",
      [c.tenantId, c.userId, p.description, p.url ?? null, p.audience ?? null, p.media])).rows[0].id;
    await audit(c.q, { action: "research.brief_created", targetType: "research_brief", targetId: id, ip: meta.ip, userAgent: meta.userAgent,
      metadata: { website: !!p.url, files: p.media.length } });
    return ok({ briefId: id }, "Brief saved");
  });
}

/** Changes what the brief says about the business (its words, website, audience or files). Suggestions are kept until asked again. */
export function updateBrief(actor: Actor, meta: Meta, briefId: string, input: z.input<typeof Basics>): Promise<Result<BriefView>> {
  return tx(actor, async (c) => {
    const r = await mustGet(c, briefId, true);
    if (r.status === "suggesting") refuse("We’re working on suggestions for this brief. Try again in a minute.");
    const p = Basics.parse(input);
    await writable(c);
    if (!(await mediaBelongs(c.q, c.tenantId, p.media))) refuse("One of the files isn’t available. Upload it again.", "media");
    await c.q.query("update research.briefs set description = $3, url = $4, audience = $5, media = $6, updated_at = now() where tenant_id = $1 and id = $2",
      [c.tenantId, r.id, p.description, p.url ?? null, p.audience ?? null, p.media]);
    await audit(c.q, { action: "research.brief_updated", targetType: "research_brief", targetId: r.id, ip: meta.ip, userAgent: meta.userAgent, metadata: { website: !!p.url, files: p.media.length } });
    return ok(await view(c, await mustGet(c, r.id)), "Brief updated");
  });
}

const TextTurn = z.object({ question: z.string().trim().min(1).max(300), answer: z.string().trim().min(1, "Type an answer").max(2000, "Up to 2,000 characters") }).strict();
const SpokenTurn = z.object({ question: z.string().trim().min(1).max(300), assetId: z.uuid("Record your answer again") }).strict();

async function nextTurn(c: Ctx, r: Row): Promise<number> {
  const n = (await c.q.query<{ n: number }>("select count(*)::int n from research.brief_turns where tenant_id = $1 and brief_id = $2", [c.tenantId, r.id])).rows[0].n;
  if (n >= MAX_TURNS) refuse(`A brief holds up to ${MAX_TURNS} answers. Edit the fields directly instead.`);
  return n;
}

/** Adds a typed answer to one of our questions. */
export function addTextTurn(actor: Actor, meta: Meta, briefId: string, input: z.input<typeof TextTurn>): Promise<Result<{ n: number }>> {
  return tx(actor, async (c) => {
    const r = await mustGet(c, briefId, true);
    const p = TextTurn.parse(input);
    await writable(c);
    const n = await nextTurn(c, r);
    await c.q.query("insert into research.brief_turns(tenant_id, brief_id, n, question, answer) values ($1, $2, $3, $4, $5)", [c.tenantId, r.id, n, p.question, p.answer]);
    await c.q.query("update research.briefs set updated_at = now() where tenant_id = $1 and id = $2", [c.tenantId, r.id]);
    await audit(c.q, { action: "research.brief_answered", targetType: "research_brief", targetId: r.id, ip: meta.ip, userAgent: meta.userAgent, metadata: { n, spoken: false } });
    return ok({ n }, "Answer saved");
  });
}

/**
 * Adds a spoken answer: a recording uploaded with purpose "voice" (startMediaUpload). It is read in the background by
 * our own speech-to-text, then deleted; until then the turn shows as waiting.
 */
export function addSpokenTurn(actor: Actor, meta: Meta, briefId: string, input: z.input<typeof SpokenTurn>): Promise<Result<{ n: number }>> {
  return tx(actor, async (c) => {
    const r = await mustGet(c, briefId, true);
    const p = SpokenTurn.parse(input);
    await writable(c);
    const a = (await c.q.query<{ id: string }>(`select id from research.media_assets where tenant_id = $1 and id = $2 and purpose = 'voice' and status = 'uploaded'
      and created_by = $3 and not exists (select 1 from research.brief_turns t where t.tenant_id = $1 and t.asset_id = $2)`, [c.tenantId, p.assetId, c.userId])).rows[0];
    if (!a) refuse("That recording isn’t available. Record your answer again.", "assetId");
    const n = await nextTurn(c, r);
    await c.q.query("insert into research.brief_turns(tenant_id, brief_id, n, question, spoken, asset_id, status) values ($1, $2, $3, $4, true, $5, 'pending')",
      [c.tenantId, r.id, n, p.question, p.assetId]);
    await c.q.query("update research.briefs set updated_at = now() where tenant_id = $1 and id = $2", [c.tenantId, r.id]);
    await audit(c.q, { action: "research.brief_answered", targetType: "research_brief", targetId: r.id, ip: meta.ip, userAgent: meta.userAgent, metadata: { n, spoken: true } });
    return ok({ n }, "Recording received. We’ll write it out in a moment.");
  });
}

/** Asks for suggestions (in the background): waits for spoken answers to be read first. */
export function suggestBrief(actor: Actor, meta: Meta, briefId: string): Promise<Result<{ status: "suggesting" }>> {
  return tx(actor, async (c) => {
    // Suggestions are worked out by the media service; without it they would wait for ever, so say so instead.
    if (!mediaConf()) refuse("Suggestions for every step aren’t set up on this site yet. Fill in each step yourself; it only takes a minute.");
    const r = await mustGet(c, briefId, true);
    if (r.status === "suggesting") refuse("We’re already working on suggestions for this brief.");
    await writable(c);
    const pending = (await c.q.query<{ n: number }>("select count(*)::int n from research.brief_turns where tenant_id = $1 and brief_id = $2 and status = 'pending'", [c.tenantId, r.id])).rows[0].n;
    if (pending) refuse("We’re still writing out your spoken answers. Try again in a moment.");
    await c.q.query("select pg_advisory_xact_lock(hashtextextended('research.brief:' || $1, 0))", [c.tenantId]);
    // Cost guard: a few at once per business, and not twice within a minute for the same brief.
    const busy = (await c.q.query<{ n: number }>("select count(*)::int n from research.briefs where tenant_id = $1 and status = 'suggesting'", [c.tenantId])).rows[0].n;
    if (busy >= MAX_SUGGESTING) refuse(`Your business has ${MAX_SUGGESTING} briefs being worked on. Wait for one to finish.`);
    const again = (await c.q.query<{ soon: boolean }>("select suggested_at > now() - interval '1 minute' soon from research.briefs where tenant_id = $1 and id = $2", [c.tenantId, r.id])).rows[0]?.soon;
    if (again) refuse("You asked for suggestions a moment ago. Try again in a minute.");
    await c.q.query("update research.briefs set status = 'suggesting', attempts = 0, next_check_at = now(), engine_run_id = null, updated_at = now() where tenant_id = $1 and id = $2", [c.tenantId, r.id]);
    await audit(c.q, { action: "research.brief_suggested", targetType: "research_brief", targetId: r.id, ip: meta.ip, userAgent: meta.userAgent, metadata: {} });
    return ok({ status: "suggesting" as const }, "Working on suggestions");
  });
}

/** A brief, with every field's suggestion and kept value. */
export function briefFor(actor: Actor, briefId: string): Promise<Result<BriefView>> {
  return tx(actor, async (c) => ok(await view(c, await mustGet(c, briefId))));
}

/** The business's briefs, newest first. */
export function listBriefs(actor: Actor): Promise<Result<{ id: string; status: BriefView["status"]; description: string; updatedAt: Date }[]>> {
  return tx(actor, async (c) => ok((await c.q.query<{ id: string; status: BriefView["status"]; description: string; updated_at: Date }>(
    "select id, status, left(description, 160) description, updated_at from research.briefs where tenant_id = $1 order by updated_at desc limit 100", [c.tenantId])).rows
    .map((r) => ({ id: r.id, status: r.status, description: r.description, updatedAt: r.updated_at }))));
}

/**
 * Sets a field to a person's own value (edited), keeps the suggestion as it is (fields omitted from `value`), or with
 * `value: null` goes back to the suggestion. Each change is audited by field name only.
 */
export function setBriefField(actor: Actor, meta: Meta, briefId: string, input: { field: string; value?: unknown; keepSuggestion?: boolean }): Promise<Result<BriefView>> {
  return tx(actor, async (c) => {
    const r = await mustGet(c, briefId, true);
    if (!BRIEF_FIELDS.includes(input.field as BriefField)) refuse("That field isn’t part of the brief.");
    const f = input.field as BriefField;
    await writable(c);
    let entry: { value: unknown; by: string; at: string; edited: boolean } | null;
    if (input.keepSuggestion) {
      const s = r.suggestions[f];
      if (!s) refuse(`There’s no suggestion for ${FIELD_LABELS[f].toLowerCase()} to keep.`, f);
      entry = { value: s!.value, by: c.userId, at: new Date().toISOString(), edited: false };
    } else if (input.value === null) {
      entry = null;
    } else {
      const v = checkFieldValue(f, input.value);
      if (!v.ok) refuse(v.error, f);
      entry = { value: (v as { value: unknown }).value, by: c.userId, at: new Date().toISOString(), edited: true };
    }
    await c.q.query(entry ? "update research.briefs set accepted = jsonb_set(accepted, array[$3], $4::jsonb), updated_at = now() where tenant_id = $1 and id = $2"
      : "update research.briefs set accepted = accepted - $3, updated_at = now() where tenant_id = $1 and id = $2",
    entry ? [c.tenantId, r.id, f, JSON.stringify(entry)] : [c.tenantId, r.id, f]);
    await audit(c.q, { action: "research.brief_field_set", targetType: "research_brief", targetId: r.id, ip: meta.ip, userAgent: meta.userAgent,
      metadata: { field: f, change: input.keepSuggestion ? "kept_suggestion" : entry ? "edited" : "cleared" } });
    return ok(await view(c, await mustGet(c, r.id)), "Saved");
  });
}

/** A research model's form, filled in from the brief (kept values first, then suggestions). Nothing is saved. */
export function briefPrefill(actor: Actor, briefId: string, modelType: "ad_test" | "idea_test" | "reaction" | "market") {
  return tx(actor, async (c) => {
    const r = await mustGet(c, briefId);
    if (!["ad_test", "idea_test", "reaction", "market"].includes(modelType)) refuse("Pick a research model.");
    const answers = (await c.q.query<{ answer: string }>("select answer from research.brief_turns where tenant_id = $1 and brief_id = $2 and status = 'ready' order by n", [c.tenantId, r.id])).rows.map((x) => x.answer);
    const p = prefillFromBrief({ description: r.description, audience: r.audience, answers, values: valuesOf(r) }, modelType);
    // Files go with the models that take them.
    const inputs = modelType === "idea_test" || modelType === "reaction" ? { ...p.inputs, media: r.media } : p.inputs;
    return ok({ ...p, inputs });
  });
}
