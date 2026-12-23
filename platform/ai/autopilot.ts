/**
 * Autopilot (design Autopilot-swqd): prepares the team's routine follow-up work and puts every piece in front of a
 * person. Auto-send is off for every business (decided 2026-12-06): nothing reaches a prospect until someone presses
 * Approve. What it prepares, each from the business's own data only:
 * - follow-up emails after calls, and each due touch of an "AI auto follow-up" run;
 * - answers to replies; follow-up texts to people who agreed to texts; meeting proposals from the rep's free time;
 * - stage changes from booked meetings and outcomes (never Won), and idle leads to reassign (the owner decides);
 * - call briefs before meetings, when the business allows it.
 * The owner sets the company ceiling, limits and rules; each person can choose less autonomy for themselves.
 */
import "server-only";
import { z } from "zod";
import { assertCan, can, type Actor } from "@/platform/identity";
import { hasService, listPeople, listTenants, listOwners, partOn, partsOffFor, tenantsWithoutPart } from "@/platform/identity";
import * as S from "@/products/launch/sales";
import { assertWritable } from "@/platform/billing";
import type { Queryable } from "@/shared/db/client";
import { withPlatform, withSystem, withTenant, SYSTEM_USER_ID } from "@/shared/db/tenant";
import { audit } from "@/shared/security/audit";
import { publish } from "@/shared/events/outbox";
import * as R from "./repo";
import { autopilotDraft, rejectSuggestion, type Meta, type Result } from "./index";

/** The four Autopilot levels: off, suggest, approve (a person approves each one) and auto. */
export const LEVELS = ["off", "suggest", "approve", "auto"] as const;
/**
 * How far Autopilot may go on its own for one kind of action: off, suggest, approve (a person approves each one) or
 * auto.
 */
export type Level = (typeof LEVELS)[number];
/** The words shown for each level. */
export const LEVEL_LABEL: Record<Level, string> = { off: "Off", suggest: "Suggest", approve: "Approve", auto: "Auto" };
const RANK: Record<Level, number> = { off: 0, suggest: 1, approve: 2, auto: 3 };

/** One row of the autonomy table, as drawn. sends = it reaches a prospect, so it never goes past Approve. */
export type ActionDef = { key: string; label: string; desc: string; opts: Level[]; def: Level; ceiling: Level; sends: boolean };
/**
 * Every action Autopilot can take, as drawn, with its allowed levels, default and ceiling. Anything that reaches a
 * prospect (sends: true) has an Approve ceiling, because a person approves every send (decision of 2026-12-06).
 */
export const ACTIONS: ActionDef[] = [
  { key: "prep", label: "Prepare call briefs", desc: "Brief, opener and questions before each call", opts: ["off", "auto"], def: "auto", ceiling: "auto", sends: false },
  { key: "draft", label: "Draft follow-ups after calls", desc: "Writes the email from the transcript and approved knowledge", opts: ["off", "suggest", "auto"], def: "auto", ceiling: "auto", sends: false },
  { key: "send", label: "Send first follow-up email", desc: "Sends from the rep’s Gmail or Outlook", opts: ["off", "approve", "auto"], def: "approve", ceiling: "approve", sends: true },
  { key: "sms", label: "Send follow-up SMS", desc: "Texts people who gave SMS consent, from your business number", opts: ["off", "approve", "auto"], def: "approve", ceiling: "approve", sends: true },
  { key: "smsReply", label: "Answer SMS replies", desc: "Drafts an answer when a prospect texts back", opts: ["off", "suggest", "approve"], def: "approve", ceiling: "approve", sends: true },
  { key: "seq", label: "Continue sequence steps", desc: "Second touch onward, until reply, meeting or opt-out", opts: ["off", "approve", "auto"], def: "approve", ceiling: "approve", sends: true },
  { key: "reply", label: "Answer replies", desc: "Drafts or sends answers to questions and objections", opts: ["off", "approve", "auto"], def: "approve", ceiling: "approve", sends: true },
  { key: "ooo", label: "Handle out-of-office", desc: "Pauses the sequence and resumes after the return date", opts: ["off", "auto"], def: "auto", ceiling: "auto", sends: false },
  { key: "book", label: "Book meetings from replies", desc: "Proposes times from both calendars and confirms", opts: ["off", "approve", "auto"], def: "approve", ceiling: "approve", sends: true },
  { key: "remind", label: "Reminders and no-show recovery", desc: "Reminder 24 h and 1 h before; reschedule if missed", opts: ["off", "approve", "auto"], def: "approve", ceiling: "approve", sends: true },
  { key: "stage", label: "Update pipeline stages", desc: "From call outcomes and replies (never Closed Won)", opts: ["off", "suggest", "approve"], def: "suggest", ceiling: "approve", sends: false },
  { key: "reassign", label: "Reassign idle leads", desc: "Moves untouched high-intent leads to an available rep", opts: ["off", "suggest", "approve"], def: "suggest", ceiling: "approve", sends: false },
  { key: "optout", label: "Suppress opt-outs", desc: "Unsubscribes, “remove me” replies and STOP texts, across every rep", opts: ["auto"], def: "auto", ceiling: "auto", sends: false },
];
const ACTION = new Map(ACTIONS.map((a) => [a.key, a]));
/** Why Auto can't be picked for an action that reaches a prospect. */
export const AUTO_OFF = "Auto-send is off: a person approves every email and text.";

/** Guardrail limits, as drawn, with the defaults the design shows. */
export const LIMITS = [
  { key: "mail", label: "Emails per mailbox per day", unit: "emails", min: 1, max: 500, def: 80 },
  { key: "sms", label: "SMS per business number per day", unit: "SMS", min: 1, max: 200, def: 40 },
  { key: "touch", label: "Max touches per lead", unit: "touches", min: 1, max: 20, def: 8 },
  { key: "gap", label: "Minimum days between touches", unit: "days", min: 0, max: 30, def: 2 },
  { key: "units", label: "Autopilot daily unit cap", unit: "units", min: 0, max: 100000, def: 2000 },
  { key: "startH", label: "Send window opens (prospect local)", unit: "h", min: 0, max: 23, def: 8 },
  { key: "endH", label: "Send window closes", unit: "h", min: 1, max: 24, def: 18 },
] as const;
/** The key of one guardrail limit. */
export type LimitKey = (typeof LIMITS)[number]["key"];

/** Rules, as drawn. locked = always on. */
export const RULES = [
  { key: "first", label: "First touch to a new contact needs approval", desc: "Always on while auto-send is off", locked: true, def: true },
  { key: "price", label: "Never offer discounts or custom terms", desc: "Only approved pricing from knowledge base", locked: true, def: true },
  { key: "neg", label: "Escalate negative or angry replies to a person", desc: "Autopilot stops and flags the thread", locked: false, def: true },
  { key: "stopReply", label: "Stop the sequence on any reply", desc: "Unless the reply is out-of-office", locked: false, def: true },
  { key: "weekend", label: "Allow weekend sends", desc: "Off by default", locked: false, def: false },
  { key: "optout", label: "Honor opt-outs instantly, everywhere", desc: "Legal requirement", locked: true, def: true },
  { key: "smsOk", label: "SMS only to people who gave consent", desc: "Every first text includes “Reply STOP to opt out”", locked: true, def: true },
  { key: "won", label: "Never mark a deal won or change its value", desc: "Always a person", locked: true, def: true },
] as const;
/** The key of one Autopilot rule. */
export type RuleKey = (typeof RULES)[number]["key"];

/** "AI auto follow-up" presets, as drawn: key, name, touches, days between, tone, channels, length, the steps. */
export type Preset = { key: string; label: string; touches: number; gap: number; tone: string; channel: string; length: string; steps: string[]; team?: boolean };
/** The AI auto follow-up presets a rep can start from, as drawn. */
export const PRESETS: Preset[] = [
  { key: "nurture", label: "Post-call nurture", touches: 5, gap: 3, tone: "Friendly", channel: "Email + call tasks", length: "Short", steps: ["Recap of the call", "Relevant case study", "Quick check-in call", "Answer to their objection", "Polite break-up"] },
  { key: "book", label: "Book the meeting", touches: 3, gap: 1, tone: "Direct", channel: "Email only", length: "Short", steps: ["3 time slots", "Reminder with 2 new slots", "Last call to book"] },
  { key: "chase", label: "No-answer chase", touches: 4, gap: 2, tone: "Professional", channel: "Email + call tasks", length: "Short", steps: ["Sorry I missed you", "Call attempt", "Short value note", "Final try"] },
  { key: "long", label: "Long-term nurture", touches: 6, gap: 30, tone: "Consultative", channel: "Email only", length: "Medium", steps: ["Industry insight", "Customer story", "Useful resource", "Quarter check-in", "New feature note", "Renewal timing ask"] },
  { key: "revive", label: "Revive a cold lead", touches: 3, gap: 7, tone: "Casual", channel: "Email + LinkedIn", length: "Short", steps: ["New trigger we spotted", "LinkedIn connect", "Worth a chat?"] },
];
/** Tones a follow-up can be written in. */
export const TONES = ["Friendly", "Professional", "Direct", "Consultative", "Casual"] as const;
/** Channels a follow-up plan can use. */
export const CHANNELS = ["Email only", "Email + call tasks", "Email + SMS", "Email + LinkedIn"] as const;
/** How long each follow-up message may be. */
export const LENGTHS = ["Short", "Medium"] as const;

/** The business's Autopilot with defaults filled in, and this person's own choices. */
export type Settings = {
  paused: boolean;
  ceiling: Record<string, Level>;
  mine: Record<string, Level>;
  limits: Record<LimitKey, number>;
  rules: Record<RuleKey, boolean>;
  presets: Preset[];
  maxTouches: number;
  digest: { email: boolean; drafts: boolean };
  canManage: boolean;
};

type Ctx = { q: Queryable; tenantId: string; userId: string; isOwner: boolean; seesTeam: boolean };
class Refusal extends Error { constructor(msg: string, public field?: string) { super(msg); } }
const refuse = (msg: string, field?: string): never => { throw new Refusal(msg, field); };
const ok = <T>(data: T, message = "Done"): Result<T> => ({ ok: true, message, data });

async function tx<T>(actor: Actor, fn: (c: Ctx) => Promise<Result<T>>): Promise<Result<T>> {
  assertCan(actor, "sales.workspace", { tenantId: actor.tenantId });
  const tenantId = actor.tenantId!;
  try {
    return await withTenant({ tenantId, userId: actor.userId, role: actor.role as "owner" | "sales" }, (q) => fn({ q, tenantId, userId: actor.userId, isOwner: actor.role === "owner", seesTeam: can(actor, "sales.team", { tenantId }) }));
  } catch (e) {
    if (e instanceof Refusal || e instanceof S.UserError) return e.field ? { ok: false, error: e.message, field: e.field } : { ok: false, error: e.message };
    if (e instanceof z.ZodError) return { ok: false, error: e.issues[0]?.message ?? "Check the details and try again." };
    throw e;
  }
}

type Row = { paused: boolean; autonomy: Record<string, string>; limits: Record<string, number>; rules: Record<string, boolean>; presets: Preset[] };
async function companyRow(q: Queryable, tenantId: string): Promise<Row> {
  return (await q.query<Row>("select paused, autonomy, limits, rules, presets from ai.autopilot where tenant_id = $1", [tenantId])).rows[0]
    ?? { paused: false, autonomy: {}, limits: {}, rules: {}, presets: [] };
}
const asLevel = (v: unknown): Level | null => (typeof v === "string" && (LEVELS as readonly string[]).includes(v) ? (v as Level) : null);

/** The company ceiling per action: the owner's choice, never past what the action allows (sends stop at Approve). */
function ceilingOf(row: Row): Record<string, Level> {
  return Object.fromEntries(ACTIONS.map((a) => {
    const v = asLevel(row.autonomy[a.key]);
    const pick = v && a.opts.includes(v) && RANK[v] <= RANK[a.ceiling] ? v : (RANK[a.def] <= RANK[a.ceiling] ? a.def : a.ceiling);
    return [a.key, pick];
  }));
}

async function load(c: { q: Queryable; tenantId: string }, userId: string | null, isOwner: boolean): Promise<Settings> {
  const row = await companyRow(c.q, c.tenantId);
  const ceiling = ceilingOf(row);
  const me = userId ? (await c.q.query<{ autonomy: Record<string, string>; digest: Record<string, boolean> }>("select autonomy, digest from ai.autopilot_people where tenant_id = $1 and user_id = $2",
    [c.tenantId, userId])).rows[0] : undefined;
  const mine = Object.fromEntries(ACTIONS.map((a) => {
    const v = asLevel(me?.autonomy?.[a.key]);
    return [a.key, v && a.opts.includes(v) && RANK[v] <= RANK[ceiling[a.key]] ? v : ceiling[a.key]];
  }));
  const limits = Object.fromEntries(LIMITS.map((l) => {
    const v = Number(row.limits[l.key]);
    return [l.key, Number.isFinite(v) && v >= l.min && v <= l.max ? Math.round(v) : l.def];
  })) as Record<LimitKey, number>;
  const rules = Object.fromEntries(RULES.map((r) => [r.key, r.locked ? true : typeof row.rules[r.key] === "boolean" ? row.rules[r.key] : r.def])) as Record<RuleKey, boolean>;
  const team = (Array.isArray(row.presets) ? row.presets : []).filter((p) => p && typeof p.key === "string").map((p) => ({ ...p, team: true }));
  return { paused: row.paused, ceiling, mine, limits, rules, presets: [...PRESETS, ...team], maxTouches: Math.min(10, limits.touch),
    digest: { email: me?.digest?.email ?? true, drafts: me?.digest?.drafts ?? true }, canManage: isOwner };
}

/** The Autopilot settings this person sees. */
export function settings(actor: Actor): Promise<Result<Settings>> {
  return tx(actor, async (c) => ok(await load(c, c.userId, c.isOwner)));
}

// ---------- Owner: pause, ceiling, limits, rules, team presets ----------

async function saveCompany(c: Ctx, meta: Meta, patch: Partial<Row>, label: string, action: string) {
  if (!c.isOwner) refuse("Only the owner changes Autopilot for the company.");
  await assertWritable(c.q, c.tenantId, "owner");
  const row = await companyRow(c.q, c.tenantId);
  const next = { ...row, ...patch };
  await c.q.query(`insert into ai.autopilot(tenant_id, paused, autonomy, limits, rules, presets, updated_by, updated_at) values ($1,$2,$3::jsonb,$4::jsonb,$5::jsonb,$6::jsonb,$7,now())
    on conflict (tenant_id) do update set paused = excluded.paused, autonomy = excluded.autonomy, limits = excluded.limits, rules = excluded.rules, presets = excluded.presets,
    updated_by = excluded.updated_by, updated_at = now()`,
    [c.tenantId, next.paused, JSON.stringify(next.autonomy), JSON.stringify(next.limits), JSON.stringify(next.rules), JSON.stringify(next.presets), c.userId]);
  await audit(c.q, { action, targetType: "autopilot", targetId: c.tenantId, ip: meta.ip, userAgent: meta.userAgent, metadata: { label } });
}

/** Pauses or resumes Autopilot for the whole business (the owner). Paused: nothing new is prepared. */
export function setPaused(actor: Actor, meta: Meta, input: { paused: boolean }): Promise<Result<undefined>> {
  return tx(actor, async (c) => {
    const paused = z.object({ paused: z.boolean() }).parse(input).paused;
    await saveCompany(c, meta, { paused }, paused ? "Paused Autopilot" : "Resumed Autopilot", paused ? "autopilot.paused" : "autopilot.resumed");
    return ok(undefined, paused ? "Autopilot paused. Nothing new is prepared until you resume it." : "Autopilot is running within guardrails");
  });
}

const Pick = z.object({ action: z.string().max(20), level: z.enum(LEVELS) });

/**
 * Sets one action's autonomy. The owner sets the company ceiling; anyone else sets their own level, never above the
 * ceiling. Auto can't be picked for anything that reaches a prospect.
 */
export function setAutonomy(actor: Actor, meta: Meta, input: z.input<typeof Pick>): Promise<Result<undefined>> {
  return tx(actor, async (c) => {
    const p = Pick.parse(input);
    const a = ACTION.get(p.action) ?? refuse("Pick an action from the list.");
    if (!a.opts.includes(p.level)) refuse("That level isn’t available for this action.");
    if (a.sends && p.level === "auto") refuse(AUTO_OFF);
    if (RANK[p.level] > RANK[a.ceiling]) refuse("Above the company ceiling");
    if (c.isOwner) {
      const row = await companyRow(c.q, c.tenantId);
      await saveCompany(c, meta, { autonomy: { ...row.autonomy, [a.key]: p.level } }, `${a.label} → ${LEVEL_LABEL[p.level]}`, "autopilot.autonomy_changed");
    } else {
      const s = await load(c, c.userId, false);
      if (RANK[p.level] > RANK[s.ceiling[a.key]]) refuse("Above the company ceiling");
      await c.q.query(`insert into ai.autopilot_people(tenant_id, user_id, autonomy) values ($1,$2,jsonb_build_object($3::text,$4::text))
        on conflict (tenant_id, user_id) do update set autonomy = ai.autopilot_people.autonomy || jsonb_build_object($3::text,$4::text), updated_at = now()`, [c.tenantId, c.userId, a.key, p.level]);
      await audit(c.q, { action: "autopilot.my_autonomy_changed", targetType: "autopilot", targetId: c.tenantId, ip: meta.ip, userAgent: meta.userAgent,
        metadata: { label: `Own Autopilot: ${a.label} → ${LEVEL_LABEL[p.level]}` } });
    }
    return ok(undefined, `${a.label}: ${LEVEL_LABEL[p.level]}`);
  });
}

const Guard = z.object({
  limits: z.record(z.string(), z.coerce.number()).optional(),
  rules: z.record(z.string(), z.boolean()).optional(),
});

/** Saves the guardrail limits and the optional rules (the owner). Locked rules stay on. */
export function saveGuardrails(actor: Actor, meta: Meta, input: z.input<typeof Guard>): Promise<Result<undefined>> {
  return tx(actor, async (c) => {
    const p = Guard.parse(input);
    const row = await companyRow(c.q, c.tenantId);
    const limits = { ...row.limits };
    for (const l of LIMITS) {
      const v = p.limits?.[l.key];
      if (v === undefined) continue;
      if (!Number.isFinite(v) || v < l.min || v > l.max) refuse(`${l.label}: pick a number from ${l.min} to ${l.max}.`, l.key);
      limits[l.key] = Math.round(v);
    }
    if ((limits.startH ?? 8) >= (limits.endH ?? 18)) refuse("The send window has to open before it closes.", "endH");
    const rules = { ...row.rules };
    for (const r of RULES) if (!r.locked && typeof p.rules?.[r.key] === "boolean") rules[r.key] = p.rules[r.key]!;
    await saveCompany(c, meta, { limits, rules }, "Changed Autopilot guardrails", "autopilot.guardrails_changed");
    return ok(undefined, "Guardrails saved");
  });
}

const PresetIn = z.object({
  label: z.string().trim().min(1, "Name the preset.").max(60, "Keep the name under 60 characters."),
  touches: z.coerce.number().int().min(1).max(10),
  gap: z.coerce.number().int().min(1, "Pick at least 1 day between follow-ups.").max(60),
  tone: z.enum(TONES), channel: z.enum(CHANNELS), length: z.enum(LENGTHS),
});

/** Publishes a preset every rep can use (the owner). */
export function saveTeamPreset(actor: Actor, meta: Meta, input: z.input<typeof PresetIn>): Promise<Result<undefined>> {
  return tx(actor, async (c) => {
    const p = PresetIn.parse(input);
    const row = await companyRow(c.q, c.tenantId);
    const presets = (Array.isArray(row.presets) ? row.presets : []).filter((x) => x.label.toLowerCase() !== p.label.toLowerCase());
    if (presets.length >= 12) refuse("You can keep up to 12 team presets. Remove one first.");
    presets.push({ key: "team-" + p.label.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40), label: p.label, touches: p.touches, gap: p.gap, tone: p.tone, channel: p.channel, length: p.length, steps: [] });
    await saveCompany(c, meta, { presets }, `Saved team preset “${p.label}”`, "autopilot.preset_saved");
    return ok(undefined, `Saved “${p.label}” for the whole team`);
  });
}

const Digest = z.object({ email: z.boolean(), drafts: z.boolean() });
/** This person's daily digest choices. */
export function saveDigest(actor: Actor, meta: Meta, input: z.input<typeof Digest>): Promise<Result<undefined>> {
  return tx(actor, async (c) => {
    const p = Digest.parse(input);
    await c.q.query(`insert into ai.autopilot_people(tenant_id, user_id, digest) values ($1,$2,$3::jsonb)
      on conflict (tenant_id, user_id) do update set digest = excluded.digest, updated_at = now()`, [c.tenantId, c.userId, JSON.stringify(p)]);
    await audit(c.q, { action: "autopilot.digest_changed", targetType: "user", targetId: c.userId, ip: meta.ip, userAgent: meta.userAgent, metadata: { label: "Changed their Autopilot digest" } });
    return ok(undefined, "Digest saved");
  });
}

// ---------- AI auto follow-up on one lead ----------

const Start = PresetIn.extend({ leadId: z.string(), preset: z.string().max(60) });

/**
 * Starts "follow up automatically until they reply" on a lead. The first message is drafted now; each later touch is
 * drafted when it's due. Every message waits for the rep's approval. Stops on a reply, a booked meeting or an opt-out.
 */
export async function startAutoFollowUp(actor: Actor, meta: Meta, input: z.input<typeof Start>): Promise<Result<{ drafted: boolean }>> {
  const started = await tx(actor, async (c) => {
    await assertWritable(c.q, c.tenantId, c.isOwner ? "owner" : "team");
    const p = Start.parse(input);
    const s = await load(c, c.userId, c.isOwner);
    if (s.paused) refuse("Autopilot is paused. Ask your owner to resume it first.");
    if (s.mine.send === "off" || s.mine.draft === "off") refuse("Follow-up drafts are switched off in Autopilot → Autonomy.");
    if (p.touches > s.maxTouches) refuse(`Your company allows up to ${s.maxTouches} follow-ups per contact.`, "touches");
    const f = await S.leadFacts(c, p.leadId);
    if ("error" in f) return refuse(f.error);
    if (f.optedOut) refuse(`${f.lead.name} opted out of contact.`);
    if (!f.lead.email) refuse(`Reveal ${f.lead.name}’s email first.`);
    const ins = await c.q.query<{ id: string }>(`insert into ai.auto_followups(tenant_id, lead_id, user_id, preset, touches, gap_days, tone, channel, length, next_at)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,now()) on conflict (tenant_id, lead_id) where status = 'active' do nothing returning id`,
      [c.tenantId, f.lead.id, c.userId, p.label, p.touches, p.gap, p.tone, p.channel, p.length]);
    if (!ins.rowCount) refuse(`${f.lead.name} already has an automatic follow-up running. Stop it first to start another.`);
    await audit(c.q, { action: "autopilot.followup_started", targetType: "lead", targetId: f.lead.id, ip: meta.ip, userAgent: meta.userAgent,
      metadata: { label: `Started “${p.label}” for ${f.lead.name}: ${p.touches} follow-ups every ${p.gap} days, each approved by a person` } });
    return ok({ runId: ins.rows[0].id, leadId: f.lead.id, name: f.lead.name, label: p.label, touches: p.touches, gap: p.gap });
  });
  if (!started.ok) return started;
  const { runId, leadId, name, label, touches, gap } = started.data;
  const first = await draftTouch(actor, { id: runId, leadId, preset: label, touches, sent: 0, gap });
  return ok({ drafted: first }, first ? `Started for ${name}. The first message is waiting for your approval in Autopilot.`
    : `Started for ${name}. The first message will be ready in Autopilot shortly.`);
}

/** Stops the automatic follow-up running on a lead. */
export function stopAutoFollowUp(actor: Actor, meta: Meta, input: { leadId: string }): Promise<Result<undefined>> {
  return tx(actor, async (c) => {
    const f = await S.leadFacts(c, z.string().parse(input.leadId));
    if ("error" in f) return refuse(f.error);
    const r = await c.q.query("update ai.auto_followups set status = 'stopped', stop_reason = 'Stopped by a person', updated_at = now() where tenant_id = $1 and lead_id = $2 and status = 'active'", [c.tenantId, f.lead.id]);
    if (!r.rowCount) refuse("Nothing is running for this lead.");
    await audit(c.q, { action: "autopilot.followup_stopped", targetType: "lead", targetId: f.lead.id, ip: meta.ip, userAgent: meta.userAgent, metadata: { label: `Stopped the automatic follow-up for ${f.lead.name}` } });
    return ok(undefined, "Automatic follow-up stopped");
  });
}

/** The automatic follow-up running on a lead, if any. */
export function autoFollowUpFor(actor: Actor, leadId: string) {
  return tx(actor, async (c) => {
    const f = await S.leadFacts(c, leadId);
    if ("error" in f) return ok(null);
    const r = (await c.q.query<{ preset: string; touches: number; sent: number; gap_days: number; next_at: Date }>(
      "select preset, touches, sent, gap_days, next_at from ai.auto_followups where tenant_id = $1 and lead_id = $2 and status = 'active'", [c.tenantId, f.lead.id])).rows[0];
    return ok(r ? { preset: r.preset, touches: r.touches, sent: r.sent, gap: r.gap_days, nextAt: r.next_at } : null);
  });
}

/** How many automatic follow-ups are running: across the team for the owner, this person's own for a salesperson (RLS). */
export function runsRunning(actor: Actor) {
  return tx(actor, async (c) => ok(Number((await c.q.query<{ n: string }>("select count(*) n from ai.auto_followups where tenant_id = $1 and status = 'active'", [c.tenantId])).rows[0]?.n ?? 0)));
}

type Run = { id: string; leadId: string; preset: string; touches: number; sent: number; gap: number };
/** The setup whose every second touch is a text, as its schedule shows in the "Follow up automatically" dialog. */
const WITH_SMS = "Email + SMS";
/** Whether a run's next touch is a text: the first is always an email, then they take turns. */
const isTextTurn = (channel: string, sent: number) => channel === WITH_SMS && sent % 2 === 1;
/** A short follow-up text. Fixed words rather than AI, so its length (its price) is known and the opt-out line is always there. */
const followUpText = (name: string, last: boolean) => {
  const first = name.split(/\s+/)[0];
  return last ? `Hi ${first}, last note from me. If a quick chat would help, just reply here. Reply STOP to opt out.`
    : `Hi ${first}, following up on my email. Is a 15-minute chat this week good for you? Reply STOP to opt out.`;
};
/** Drafts a run's next touch and moves the run on. `text` queues it as a text; without it the touch is an email written by AI. */
async function draftTouch(actor: Actor, run: Run, opts: { text?: (why: string, dedupe: string) => Promise<boolean>; note?: string } = {}): Promise<boolean> {
  const n = run.sent + 1;
  const why = `“${run.preset}”, follow-up ${n} of ${run.touches}.${opts.note ? ` ${opts.note}` : ""} Nothing is sent until you approve it.`, dedupe = `run:${run.id}:${n}`;
  const r = opts.text ? { ok: await opts.text(why, dedupe) } : await autopilotDraft(actor, "follow_up", run.leadId, { why, dedupe });
  await withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as "owner" | "sales" }, (q) =>
    q.query(`update ai.auto_followups set sent = $3, next_at = now() + make_interval(days => gap_days), status = case when $3 >= touches then 'finished' else status end, updated_at = now()
      where tenant_id = $1 and id = $2 and status = 'active' and sent < $3`, [actor.tenantId, run.id, n]));
  return r.ok;
}

// ---------- The approval queue ----------

/** One item in the approval queue, ready to show. */
export type QueueItem = { id: string; kind: R.Kind; type: string; title: string; meta: string; subject: string; body: string; why: string; okLabel: string; leadId: string; filter: string;
  editable: boolean; owner: string | null; createdAt: Date };

const TYPE: Partial<Record<R.Kind, string>> = { follow_up: "Follow-up email", reply: "Reply", sms: "Follow-up SMS", meeting: "Meeting proposal", stage: "Stage change", reassign: "Reassignment" };
const FILTER: Partial<Record<R.Kind, string>> = { follow_up: "Emails", reply: "Reply", sms: "SMS", meeting: "Meeting", stage: "Stage", reassign: "Stage" };
const OK_LABEL: Partial<Record<R.Kind, string>> = { follow_up: "Approve & send", reply: "Approve & send", sms: "Approve & send SMS", meeting: "Send proposal", stage: "Approve", reassign: "Approve" };

function toItem(r: R.Row, names: Map<string, string>): QueueItem {
  const c = r.content as Record<string, unknown>;
  const str = (k: string) => (typeof c[k] === "string" ? (c[k] as string) : "");
  const lead = str("lead");
  const first = r.kind === "follow_up" && c.firstTouch === true;
  const type = first ? "First-touch email" : TYPE[r.kind] ?? r.kind;
  const title = r.kind === "stage" || r.kind === "reassign" ? str("title") || lead : `To ${lead}`;
  return { id: r.id, kind: r.kind, type, title, meta: str("meta") || (r.engine === "demo" ? "Demo writer" : ""), subject: str("subject"), body: str("body"), why: r.why ?? str("why"),
    okLabel: OK_LABEL[r.kind] ?? "Approve", leadId: r.leadId, filter: FILTER[r.kind] ?? "All", editable: ["follow_up", "reply", "sms", "meeting"].includes(r.kind),
    owner: names.get(r.userId) ?? null, createdAt: r.createdAt };
}

/** The queue: this person's drafts; the owner sees everyone's. */
export function queue(actor: Actor): Promise<Result<QueueItem[]>> {
  return tx(actor, async (c) => {
    const rows = await R.queue(c.q, c.tenantId, c.seesTeam ? null : c.userId);
    const names = c.seesTeam ? new Map((await S.teamSellers(c)).map((p) => [p.id, p.name])) : new Map<string, string>();
    return ok(rows.map((r) => toItem(r, names)));
  });
}

const Decide = z.object({
  suggestionId: z.string().uuid("That draft no longer exists."),
  subject: z.string().trim().max(200, "Keep the subject under 200 characters.").optional(),
  body: z.string().trim().max(10_000, "Keep the message under 10,000 characters.").optional(),
});

/** Inside the send window, and on a weekday unless weekend sends are allowed. Uses the business's sales-shop time zone. */
function inWindow(s: Settings, zone: string, now = new Date()): string | null {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", hourCycle: "h23", weekday: "short" }).formatToParts(now).map((p) => [p.type, p.value]));
  const h = Number(parts.hour);
  if (!s.rules.weekend && (parts.weekday === "Sat" || parts.weekday === "Sun")) return "Weekend sends are off in your guardrails. Approve it on Monday, or ask your owner to allow weekend sends.";
  if (h < s.limits.startH || h >= s.limits.endH) return `Your guardrails send between ${s.limits.startH}:00 and ${s.limits.endH}:00. Approve it inside that window.`;
  return null;
}

/**
 * Approves one draft and does what it says: sends the email or text from the rep's own mailbox or the business number,
 * proposes meeting times, moves the stage or reassigns the leads. The draft is claimed first, so it can't go twice; if
 * sending fails it goes back in the queue with the reason.
 */
export async function approve(actor: Actor, meta: Meta, input: z.input<typeof Decide>): Promise<Result<undefined>> {
  const claim = await tx(actor, async (c) => {
    await assertWritable(c.q, c.tenantId, c.isOwner ? "owner" : "team");
    const p = Decide.parse(input);
    const row = await R.get(c.q, c.tenantId, p.suggestionId);
    if (!row || !R.QUEUE_KINDS.includes(row.kind)) return refuse("That draft no longer exists.");
    if (row.userId !== c.userId && !c.isOwner) refuse("That draft isn’t yours to approve.");
    if (row.status !== "draft") refuse(row.status === "approved" ? "That draft was already approved." : "That draft was already decided.");
    if (row.kind === "reassign" && !c.isOwner) refuse("Only the owner reassigns leads.");
    const s = await load(c, c.userId, c.isOwner);
    const content = { ...(row.content as Record<string, unknown>) };
    if (p.subject !== undefined && ["follow_up", "reply", "meeting"].includes(row.kind)) content.subject = p.subject;
    if (p.body !== undefined && ["follow_up", "reply", "sms", "meeting"].includes(row.kind)) content.body = p.body;
    const sends = ["follow_up", "reply", "sms", "meeting"].includes(row.kind);
    if (sends) {
      if (!String(content.body ?? "").trim()) refuse(row.kind === "sms" ? "Write a message before sending this SMS" : "Write the message first.");
      const zone = String(((await S.getSetupData(c)).listening as Record<string, unknown> | undefined)?.timezone ?? "America/Chicago");
      const why = inWindow(s, zone);
      if (why) refuse(why);
      const today = (await R.countsByUser(c.q, c.tenantId, startOfDay())).find((x) => x.userId === c.userId)?.approved ?? 0;
      if (row.kind === "sms" ? today >= s.limits.sms : today >= s.limits.mail) refuse(`You’ve reached today’s Autopilot limit of ${row.kind === "sms" ? s.limits.sms + " texts" : s.limits.mail + " emails"}.`);
    }
    if (!(await R.decide(c.q, c.tenantId, row.id, "approved", c.userId, content))) refuse("That draft was already decided.");
    // Edited here, or earlier with "Save changes" (edit() marks the draft), counts as edited for learning.
    const edited = (p.body !== undefined && p.body !== (row.content as Record<string, unknown>).body) || (row.content as Record<string, unknown>).editedByPerson === true;
    await publish(c.q, { type: "ai.draft_approved", payload: { suggestionId: row.id, leadId: row.leadId, kind: row.kind, via: "autopilot", edited } });
    await audit(c.q, { action: "ai.draft_approved", targetType: "ai_suggestion", targetId: row.id, ip: meta.ip, userAgent: meta.userAgent,
      metadata: { label: `Approved in Autopilot: ${TYPE[row.kind] ?? row.kind} · ${String(content.lead ?? content.title ?? "")}`.slice(0, 200), lead: row.leadId, edited } });
    return ok({ row, content });
  });
  if (!claim.ok) return claim;
  const { row, content } = claim.data;
  const str = (k: string) => String(content[k] ?? "");
  let done: S.Result<unknown>;
  if (row.kind === "follow_up" || row.kind === "reply" || row.kind === "meeting") {
    done = await S.sendLeadEmail(actor, meta, { leadId: row.leadId, subject: str("subject") || "Following up", body: str("body"), asReply: row.kind !== "follow_up" });
  } else if (row.kind === "sms") {
    done = await S.sendConsentedText(actor, meta, { leadId: row.leadId, body: str("body") });
  } else if (row.kind === "stage") {
    done = await S.moveStage(actor, meta, { leadId: row.leadId, stage: str("stage") as S.Stage });
  } else {
    const ids = Array.isArray(content.leadIds) ? (content.leadIds as string[]) : [row.leadId];
    let moved = 0, last: S.Result<unknown> = { ok: true, message: "", data: undefined };
    for (const id of ids.slice(0, 50)) { last = await S.reassignLead(actor, meta, { leadId: id, to: str("to") }); if (last.ok) moved++; }
    done = moved ? { ok: true, message: `${moved} ${moved === 1 ? "lead" : "leads"} moved to ${str("toName")}`, data: undefined } : last;
  }
  if (!done.ok) {
    await withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as "owner" | "sales" }, (q) => R.reopen(q, actor.tenantId!, row.id));
    return { ok: false, error: `${done.error} It’s back in the queue.` };
  }
  const message = row.kind === "sms" ? "Text sent from your business number" : row.kind === "stage" ? done.message : row.kind === "reassign" ? done.message
    : (done.data as { demo?: boolean } | undefined)?.demo ? "Approved. Demo mailbox: nothing was really sent." : "Approved and sent from your mailbox";
  return ok(undefined, message);
}

/** Saves an edit to a draft without approving it. */
export function edit(actor: Actor, meta: Meta, input: z.input<typeof Decide>): Promise<Result<undefined>> {
  return tx(actor, async (c) => {
    const p = Decide.parse(input);
    const row = await R.get(c.q, c.tenantId, p.suggestionId);
    if (!row || !R.QUEUE_KINDS.includes(row.kind) || row.status !== "draft") return refuse("That draft no longer exists.");
    if (row.userId !== c.userId && !c.isOwner) refuse("That draft isn’t yours to change.");
    const content = { ...(row.content as Record<string, unknown>) };
    if (p.subject !== undefined) content.subject = p.subject;
    if (p.body !== undefined) content.body = p.body;
    content.editedByPerson = true;
    await R.editDraft(c.q, c.tenantId, row.id, content);
    await audit(c.q, { action: "ai.draft_edited", targetType: "ai_suggestion", targetId: row.id, ip: meta.ip, userAgent: meta.userAgent, metadata: { label: "Edited a draft in Autopilot", lead: row.leadId } });
    return ok(undefined, "Changes saved");
  });
}

/** Throws a draft away. */
export function reject(actor: Actor, meta: Meta, input: { suggestionId: string }) {
  return rejectSuggestion(actor, meta, input);
}

/** Approves several drafts in turn. Each one is checked and sent on its own; the result says how many went. */
export async function approveMany(actor: Actor, meta: Meta, input: { ids: string[] }): Promise<Result<{ approved: number; failed: number }>> {
  const ids = z.array(z.string().uuid()).max(50, "Approve up to 50 at a time.").parse(input.ids);
  if (!ids.length) return { ok: false, error: "Select at least one draft." };
  let approved = 0, failed = 0, firstError = "";
  for (const id of ids) {
    const r = await approve(actor, meta, { suggestionId: id });
    if (r.ok) approved++; else { failed++; firstError ||= r.error; }
  }
  if (!approved) return { ok: false, error: firstError };
  return ok({ approved, failed }, failed ? `${approved} approved. ${failed} couldn’t go: ${firstError}` : `${approved} approved`);
}

// ---------- Live activity and capacity ----------

const startOfDay = () => { const d = new Date(); d.setUTCHours(0, 0, 0, 0); return d; };

/** The live feed: every piece of work labelled Automatic, Drafted, Approved or Rejected, and today's counts. */
export function activity(actor: Actor) {
  return tx(actor, async (c) => {
    const rows = await R.recent(c.q, c.tenantId, c.seesTeam ? null : c.userId, 30);
    const feed = rows.map((r) => {
      const content = r.content as Record<string, unknown>;
      const what = TYPE[r.kind] ?? (r.kind === "brief" ? "Call brief" : r.kind === "call_summary" ? "Call summary" : "Meeting summary");
      const who = String(content.lead ?? content.title ?? "");
      if (r.status === "approved") return { k: "Approved", t: `Approved: ${what} · ${who}`, s: r.kind === "sms" ? "Sent from your business number" : r.kind === "stage" || r.kind === "reassign" ? "Changed by a person" : "Sent by a person", at: r.decidedAt ?? r.createdAt };
      if (r.status === "rejected") return { k: "Rejected", t: `Rejected: ${what} · ${who}`, s: "Nothing was sent", at: r.decidedAt ?? r.createdAt };
      if (r.kind === "brief" || r.kind === "call_summary") return { k: "Automatic", t: `${what} prepared for ${who}`, s: r.why ?? "Ready on the lead", at: r.createdAt };
      return { k: "Drafted", t: `${what} drafted · ${who}`, s: "Waiting for approval", at: r.createdAt };
    });
    const today = (await R.countsByUser(c.q, c.tenantId, startOfDay())).filter((x) => c.seesTeam || x.userId === c.userId);
    const sum = (k: "drafted" | "approved" | "rejected" | "waiting") => today.reduce((a, x) => a + x[k], 0);
    return ok({ feed, today: [{ l: "Drafted today", v: sum("drafted") }, { l: "Approved today", v: sum("approved") }, { l: "Rejected today", v: sum("rejected") }, { l: "Waiting now", v: sum("waiting") }] });
  });
}

/** A manual baseline for rep-equivalents: meaningful touches a rep makes in a day without help. */
export const MANUAL_BASELINE = 22;

/** Per seller over the last 30 days: calls, follow-ups and replies a day, hours saved, rep-equivalents and the bottleneck. */
export function capacity(actor: Actor) {
  return tx(actor, async (c) => {
    const since = new Date(Date.now() - 30 * 86400000);
    const people = (await S.teamSellers(c)).filter((p) => c.seesTeam || p.id === c.userId);
    const acts = await S.touchesByUser(c, since);
    const drafts = await R.countsByUser(c.q, c.tenantId, since);
    const leads = await S.workLeads(c);
    const per = (n: number) => Math.round((n / 30) * 10) / 10;
    return ok(people.map((p) => {
      const a = acts.find((x) => x.userId === p.id) ?? { calls: 0, followUps: 0 };
      const d = drafts.find((x) => x.userId === p.id) ?? { approved: 0, replies: 0, waiting: 0 };
      const idle = leads.filter((l) => l.ownerId === p.id && !l.lastTouchAt && +l.createdAt < Date.now() - 2 * 86400000).length;
      const hours = Math.round(((d.approved * 6) / 60 / (30 / 7)) * 10) / 10;
      const equiv = Math.round(((a.calls + a.followUps + d.approved) / 30 / MANUAL_BASELINE) * 10) / 10;
      const bottleneck = d.waiting >= 5 ? `Approvals (${d.waiting} waiting)` : idle >= 3 ? "Idle leads" : a.calls === 0 ? "No calls logged" : "—";
      return { id: p.id, name: p.name, calls: per(a.calls), followUps: per(a.followUps), replies: per(d.replies), hours: `${hours} h`, equiv, bottleneck };
    }));
  });
}

// ---------- The scheduled run ----------

const DAY = 86400000;

/**
 * Every few minutes, for each business with Autopilot running: drafts the due touches of auto follow-ups, then looks at
 * open leads and queues the work a person should decide on. Each piece is queued once (dedupe key) and only within the
 * person's chosen autonomy and the company's daily unit cap. Nothing here sends anything.
 */
export async function runAutopilot(maxTenants = 50, only?: string[]): Promise<{ businesses: number; queued: number }> {
  const active = await withPlatform({ userId: SYSTEM_USER_ID }, async (q) => {
    // A business whose Autopilot is switched off gets no drafts and no follow-ups; its runs wait where they are.
    const off = await tenantsWithoutPart(q, "launch.sales.autopilot");
    return (await listTenants(q)).filter((t) => t.status === "active" && !off.has(t.id) && (!only || only.includes(t.id))).map((t) => t.id).sort();
  });
  // More businesses than one run handles: each 5-minute window starts further along the list, so every business gets its turn.
  const start = active.length > maxTenants ? (Math.floor(Date.now() / 300_000) * maxTenants) % active.length : 0;
  const tenants = [...active.slice(start), ...active.slice(0, start)].slice(0, maxTenants);
  let queued = 0, businesses = 0;
  for (const tenantId of tenants) {
    const plan = await withSystem(tenantId, async (q) => {
      const row = await companyRow(q, tenantId);
      if (row.paused) return null;
      const owners = await listOwners(q, tenantId);
      const who = { q, tenantId, userId: SYSTEM_USER_ID, isOwner: true, seesTeam: true };
      const leads = await S.workLeads(who);
      const sellers = await S.teamSellers(who);
      const runs = (await q.query<{ id: string; lead_id: string; user_id: string; preset: string; touches: number; sent: number; gap_days: number; channel: string }>(
        "select id, lead_id, user_id, preset, touches, sent, gap_days, channel from ai.auto_followups where tenant_id = $1 and status = 'active' and next_at <= now() limit 20", [tenantId])).rows;
      const people = await q.query<{ user_id: string; autonomy: Record<string, string> }>("select user_id, autonomy from ai.autopilot_people where tenant_id = $1", [tenantId]);
      // Autopilot can be switched off for one person too (Team → person): their runs wait and nothing new is drafted for them.
      const team = await listPeople(q, tenantId), off = await partsOffFor(q, tenantId);
      const without = new Set(team.filter((u) => !partOn(u.partsOff, "launch.sales.autopilot")).map((u) => u.id));
      // Who can't text leads: a text drafted for them could never be approved, so their runs stay on email.
      const noTexts = new Set(team.filter((u) => !hasService(u.services, "sms") || !partOn([...off, ...u.partsOff], "launch.sales.texts")).map((u) => u.id));
      // Leads whose follow-up already includes texts, so the "no reply for 2 days" text below doesn't double them.
      const texting = new Set((await q.query<{ lead_id: string }>("select lead_id from ai.auto_followups where tenant_id = $1 and status = 'active' and channel = $2", [tenantId, WITH_SMS])).rows.map((x) => x.lead_id));
      return { row, owners, leads, sellers, runs, people: people.rows, without, noTexts, texting };
    });
    if (!plan) continue;
    businesses++;
    const ceiling = ceilingOf(plan.row);
    const levelFor = (userId: string, key: string): Level => {
      const own = asLevel(plan.people.find((p) => p.user_id === userId)?.autonomy?.[key]);
      return own && RANK[own] <= RANK[ceiling[key]] ? own : ceiling[key];
    };
    const roleOf = (userId: string) => (plan.sellers.find((s) => s.id === userId)?.role === "owner" ? "owner" : "sales") as "owner" | "sales";
    const asActor = (userId: string): Actor => ({ userId, tenantId, role: roleOf(userId) });
    const byLead = new Map(plan.leads.map((l) => [l.id, l]));

    const rule = async (userId: string, leadId: string, kind: R.Kind, dedupe: string, why: string, content: Record<string, unknown>) => {
      if (plan.without.has(userId)) return false;
      const fresh = await withSystem(tenantId, async (q) => {
        if (await R.hasDedupe(q, tenantId, dedupe)) return false;
        const row = await R.insert(q, tenantId, { leadId, userId, kind, status: "draft", content, sources: [], flags: [], engine: "demo", credits: 0, why, dedupe });
        await publish(q, { type: "ai.suggestion_created", payload: { suggestionId: row.id, leadId, kind } });
        return true;
      });
      if (fresh) queued++;
      return fresh;
    };

    // A text needs the person's recorded consent, a number that isn't on a do-not-call list, and a sender who may text.
    const mayText = (l: (typeof plan.leads)[number], userId: string) =>
      levelFor(userId, "sms") !== "off" && !plan.noTexts.has(userId) && l.smsConsent && !!l.phone && !l.phoneDnc;

    // Auto follow-up runs: stop on a reply, a meeting or an opt-out; otherwise draft the due touch.
    for (const r of plan.runs) {
      const l = byLead.get(r.lead_id);
      const stop = !l ? "The lead was closed" : l.optedOut ? "They opted out" : l.nextMeetingAt ? "A meeting was booked" : l.lastReplyAt && plan.row.rules.stopReply !== false ? "They replied" : null;
      if (stop) { await withSystem(tenantId, (q) => q.query("update ai.auto_followups set status = 'stopped', stop_reason = $3, updated_at = now() where tenant_id = $1 and id = $2", [tenantId, r.id, stop])); continue; }
      if (plan.without.has(r.user_id)) continue;
      if (r.sent >= 1 && levelFor(r.user_id, "seq") === "off") continue;
      const run: Run = { id: r.id, leadId: r.lead_id, preset: r.preset, touches: r.touches, sent: r.sent, gap: r.gap_days };
      const textDue = isTextTurn(r.channel, r.sent);
      if (textDue && l && mayText(l, r.user_id)) {
        // rule() counts it as queued.
        await draftTouch(asActor(r.user_id), run, { text: (why, dedupe) => rule(r.user_id, r.lead_id, "sms", dedupe, why,
          { lead: `${l.name} · ${l.company}`, meta: "Text consent on record", body: followUpText(l.name, r.sent + 1 >= r.touches) }) });
      } else if (await draftTouch(asActor(r.user_id), run, textDue ? { note: "An email instead of a text: they haven’t agreed to texts, or texting is off." } : {})) queued++;
    }

    for (const l of plan.leads) {
      if (l.optedOut) continue;
      const label = `${l.name} · ${l.company}`;
      // Stage: a booked meeting moves New/Contacted to Meeting booked; a "Wrong fit" outcome suggests Lost. Never Won.
      if (levelFor(l.ownerId, "stage") !== "off") {
        if (l.nextMeetingAt && (l.stage === "new" || l.stage === "contacted"))
          await rule(l.ownerId, l.id, "stage", `stage:${l.id}:meeting`, "A meeting is on the calendar; the stage wasn’t updated.",
            { lead: label, title: `${l.company} → Meeting booked`, stage: "meeting", body: `${label}\n${S.STAGE_LABEL[l.stage]} → Meeting booked` });
        else if (l.lastOutcome === "wrong_fit" && l.stage !== "lost")
          await rule(l.ownerId, l.id, "stage", `stage:${l.id}:lost`, "The last outcome was “Wrong fit”.",
            { lead: label, title: `${l.company} → Lost`, stage: "lost", body: `${label}\n${S.STAGE_LABEL[l.stage]} → Lost` });
      }
      // Text: emailed 2+ days ago, no reply since, agreed to texts, a phone number we may call.
      if (mayText(l, l.ownerId) && !plan.texting.has(l.id) && l.lastEmailAt && +l.lastEmailAt < Date.now() - 2 * DAY
        && (!l.lastReplyAt || +l.lastReplyAt < +l.lastEmailAt) && !l.nextMeetingAt) {
        await rule(l.ownerId, l.id, "sms", `sms:${l.id}:${+l.lastEmailAt}`, "No reply to the email for 2 days. They agreed to texts.",
          { lead: label, meta: "Text consent on record", body: followUpText(l.name, false) });
      }
    }

    // Reassign (the owner decides): new leads nobody has touched for 2+ days, to the seller with the fewest open leads.
    if (plan.owners[0] && plan.sellers.length > 1 && ceiling.reassign !== "off") {
      const idle = plan.leads.filter((l) => !l.lastTouchAt && l.stage === "new" && +l.createdAt < Date.now() - 2 * DAY);
      const byOwner = new Map<string, typeof idle>();
      for (const l of idle) byOwner.set(l.ownerId, [...(byOwner.get(l.ownerId) ?? []), l]);
      for (const [from, ls] of byOwner) {
        if (ls.length < 2) continue;
        const to = plan.sellers.filter((s) => s.id !== from).sort((a, b) => a.open - b.open)[0];
        if (!to) continue;
        const fromName = plan.sellers.find((s) => s.id === from)?.name ?? "a teammate";
        const day = new Date().toISOString().slice(0, 10);
        await rule(plan.owners[0].id, ls[0].id, "reassign", `reassign:${from}:${day}`, `High-intent leads untouched for 2+ days.`,
          { lead: `${ls.length} idle leads`, title: `${ls.length} idle leads from ${fromName} → ${to.name}`, to: to.id, toName: to.name, leadIds: ls.map((l) => l.id),
            body: `${ls.slice(0, 3).map((l) => `${l.name} (${l.company})`).join(", ")}${ls.length > 3 ? `, ${ls.length - 3} more` : ""}\n${to.name} has ${to.open} open leads` });
      }
    }

    // AI drafts, within the daily unit cap: answers to replies, then follow-ups after calls with a good outcome.
    let budget = Math.max(0, Number(plan.row.limits.units ?? 2000));
    for (const l of plan.leads) {
      if (budget <= 0) break;
      if (l.optedOut || !l.email) continue;
      const repliedLast = l.lastReplyAt && (!l.lastTouchAt || +l.lastReplyAt > +l.lastTouchAt);
      if (repliedLast && l.replyId && levelFor(l.ownerId, "reply") !== "off") {
        const r = await autopilotDraft(asActor(l.ownerId), "follow_up", l.id, { as: "reply", why: "They replied to your email. Reply rate drops after 24 h.", dedupe: `reply:${l.id}:${l.replyId}` });
        if (r.ok) { queued++; budget -= r.data.engine === "live" ? 1 : 0; }
        continue;
      }
      // A call with a good outcome and no email since: draft the follow-up the rep promised.
      const call = l.lastCall;
      if (call && (call.outcome === "interested" || call.outcome === "not_now") && +call.at > Date.now() - 2 * DAY && (!l.lastEmailAt || +l.lastEmailAt < +call.at)
        && levelFor(l.ownerId, "draft") !== "off" && levelFor(l.ownerId, "send") !== "off") {
        const r = await autopilotDraft(asActor(l.ownerId), "follow_up", l.id, { why: `After the call on ${call.at.toISOString().slice(0, 10)} (${S.OUTCOME_LABEL[call.outcome]}).`, dedupe: `call:${l.id}:${call.id}` });
        if (r.ok) { queued++; budget -= r.data.engine === "live" ? 1 : 0; }
      }
    }
  }
  return { businesses, queued };
}

/** Whether this person may manage Autopilot for the company (the owner). */
export const canManage = (actor: Actor) => can(actor, "team.manage", { tenantId: actor.tenantId });
