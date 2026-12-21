/**
 * The AI sales assistant: call prep, follow-up drafts, meeting summaries, hot-lead flags and next actions.
 * - Only the current business's data: everything is read through the sales module inside one RLS transaction.
 * - Sources shown: every point cites the numbered sources it came from.
 * - Nothing is sent: drafts wait for the rep, and approving logs it and hands the rep a ready-to-send email.
 * - Imported text is cleaned and fenced (guard.ts), and answers are checked before anyone sees them (check.ts).
 */
import "server-only";
import { z } from "zod";
import { assertCan, can, type Actor } from "@/modules/identity/permissions";
import * as S from "@/modules/sales";
import { priceBook } from "@/modules/admin/price-book";
import * as Ledger from "@/modules/billing/ledger";
import { aiCapAllows } from "@/modules/billing/ai-cap";
import { assertWritable, ReadOnlyAccount } from "@/modules/billing/standing";
import { withPlatform, withSystem, withTenant, SYSTEM_USER_ID } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { registerConsumer } from "@/shared/events/consume";
import type { DeliveredEvent } from "@/shared/events/contracts";
import { calling, modelFailure } from "@/modules/integrations";
import { audit } from "@/shared/security/audit";
import { publish } from "@/shared/events/outbox";
import { buildContext, type Flag } from "./context";
import { checkAnswer, type Brief, type FollowUp, type Summary } from "./check";
import { scrubDraft, type Allowed } from "@/shared/security/prompt-guard";
import { hotList, scoreLead, HOT_THRESHOLD, type HotLead } from "./hot";
import { currentModel } from "./model";
import { ask } from "./gateway";
import * as R from "./repo";

export type { Brief, FollowUp, Summary, HotLead };
/** A cited point in an assistant answer, re-exported for screens. */
export type { Point } from "@/shared/security/prompt-guard";
export { setModelForTests } from "./model";
/** What every assistant action returns: a message and data, or an error (with the field it belongs to). */
export type Result<T = undefined> = { ok: true; message: string; data: T } | { ok: false; error: string; field?: string };
/** The caller's IP and user agent, for the audit log. */
export type Meta = { ip: string; userAgent: string };
/**
 * An assistant answer for a lead: its kind, state, content, sources, warnings and whether it came from the demo or
 * live writer.
 */
export type Suggestion = { id: string; leadId: string; kind: R.Kind; status: R.Status; content: Brief | FollowUp | Summary; sources: R.SourceRef[]; flags: Flag[];
  engine: "demo" | "live"; createdAt: Date };

/** How many assistant requests one rep may make per hour. */
export const HOURLY_LIMIT = 30;
const TRY_AGAIN = "The assistant couldn’t answer just now. Nothing was charged. Try again in a minute.";
const KIND_LABEL: Record<R.Kind, string> = { brief: "call prep", follow_up: "follow-up draft", summary: "meeting summary", call_summary: "call summary",
  reply: "reply draft", sms: "text draft", meeting: "meeting proposal", stage: "stage change", reassign: "reassignment" };

class Refusal extends Error { constructor(msg: string, public field?: string) { super(msg); } }
const refuse = (msg: string, field?: string): never => { throw new Refusal(msg, field); };
const ok = <T>(data: T, message = "Done"): Result<T> => ({ ok: true, message, data });
type Ctx = S.Who;

/** One business transaction for this person. Fixable mistakes come back as { ok: false }. */
async function tx<T>(actor: Actor, fn: (c: Ctx) => Promise<Result<T>>): Promise<Result<T>> {
  assertCan(actor, "sales.workspace", { tenantId: actor.tenantId });
  const tenantId = actor.tenantId!;
  try {
    const seesTeam = can(actor, "sales.team", { tenantId });
    return await withTenant({ tenantId, userId: actor.userId, role: actor.role as "owner" | "sales" }, (q) =>
      fn({ q, tenantId, userId: actor.userId, isOwner: actor.role === "owner", seesTeam }));
  } catch (e) {
    if (e instanceof Refusal || e instanceof S.UserError) return e.field ? { ok: false, error: e.message, field: e.field } : { ok: false, error: e.message };
    if (e instanceof z.ZodError) return { ok: false, error: e.issues[0]?.message ?? "Check the details and try again." };
    if (e instanceof ReadOnlyAccount) return { ok: false, error: e.message };
    throw e;
  }
}

/** Autopilot always says why it prepared a draft; a draft the rep asked the assistant for has no reason. Learning tells them apart. */
const viaOf = (r: R.Row): "assistant" | "autopilot" => (r.why ? "autopilot" : "assistant");
/** Whether the person changed a summary before saving it: the screen pre-fills the points, one per line. */
const summaryEdited = (content: unknown, saved: string) => {
  const points = (content as { points?: { text: string }[] }).points ?? [];
  return points.map((x) => x.text).join("\n").trim() !== saved.trim();
};
const toSuggestion = (r: R.Row): Suggestion => ({ id: r.id, leadId: r.leadId, kind: r.kind, status: r.status, content: r.content as Suggestion["content"], sources: r.sources,
  flags: r.flags, engine: r.engine, createdAt: r.createdAt });
const allowedFor = (f: S.LeadFacts): Allowed => ({ emails: f.lead.email ? [f.lead.email] : [], urls: f.company?.website ? [f.company.website] : [], phones: f.lead.phone ? [f.lead.phone] : [] });

/**
 * Price-book key for automatic call summaries. They read a whole call transcript, so they cost us several times a short
 * draft (pricing review 2026-12-05) and are priced on their own; briefs, follow-ups and lead summaries stay on "ai".
 */
export const CALL_SUMMARY_OP = "ai_summary";

/** Refused while the account is read-only after an unpaid bill, then when the credits don't cover it. */
async function assertCanSpend(c: Ctx, credits: number) {
  await assertWritable(c.q, c.tenantId, c.isOwner ? "owner" : "team");
  if (!credits) return;
  if ((await Ledger.spendableBalance(c.q, c.tenantId)) < credits) refuse("Your business is out of credits. Ask your owner to top up.");
  // The owner's monthly AI cap (owner's choice 2026-12-14). Checked before the model is asked and again before charging.
  if (!(await aiCapAllows(c.q, c.tenantId, credits))) refuse(AI_CAP_REACHED);
}

/** Shown when the owner's monthly AI cap is used up. Says how to recover, and doesn't blame the person asking. */
export const AI_CAP_REACHED = "Your business has used this month’s AI limit. Your owner can raise it in Billing.";

/** Shared path for every model task: check, read, ask (outside any transaction), check the answer, then save, charge and audit. */
/** Autopilot's extras for a draft it prepares itself: stored as a reply, why it was prepared, and a key so it's prepared once. */
export type DraftExtra = { as?: "reply"; why?: string; dedupe?: string };

async function generate(actor: Actor, meta: Meta, kind: "brief" | "follow_up" | "summary", leadId: string, notes?: string, extra: DraftExtra = {}): Promise<Result<Suggestion>> {
  const model = currentModel();
  const pre = await tx(actor, async (c) => {
    const f = await S.leadFacts(c, leadId);
    if ("error" in f) return refuse(f.error);
    if (f.optedOut && kind !== "summary") refuse(`${f.lead.name} opted out of contact, so the assistant won’t prepare outreach.`);
    if ((await R.countSince(c.q, c.tenantId, c.userId, new Date(Date.now() - 3600_000))) >= HOURLY_LIMIT)
      refuse(`You’ve asked the assistant ${HOURLY_LIMIT} times this hour. Try again later.`);
    const price = model.engine === "live" ? (await priceBook(c.q)).ops.find((o) => o.key === "ai")?.credits ?? 1 : 0;
    await assertCanSpend(c, price);
    return ok({ facts: f, price });
  });
  if (!pre.ok) return pre;
  const { facts, price } = pre.data;
  const built = buildContext(facts, kind, notes);
  const known = new Set(built.facts.sources.map((s) => s.id));
  const allowed = allowedFor(facts);

  let raw: unknown;
  try {
    // tx() above already refused an actor with no business, so tenantId is set here.
    raw = await ask(model, `sales.${kind}`, { tenantId: actor.tenantId!, userId: actor.userId }, { task: kind, prompt: built.prompt, facts: built.facts });
  } catch (e) {
    // Only the failure kind and its fixed reason: a raw error can quote the model's answer, which may name a lead (S-116).
    console.error(`[ai] ${kind} failed: ${modelFailure(e).kind}: ${modelFailure(e).message}`);
    return { ok: false, error: TRY_AGAIN };
  }
  const answer = kind === "brief" ? checkAnswer("brief", raw, known, allowed) : kind === "follow_up" ? checkAnswer("follow_up", raw, known, allowed) : checkAnswer("summary", raw, known, allowed);
  if (!answer) return { ok: false, error: TRY_AGAIN };
  const leadLabel = `${built.facts.lead.name} · ${built.facts.lead.company}`;
  const content = kind === "follow_up" ? { ...answer, to: facts.lead.email, lead: leadLabel } : { ...answer, lead: leadLabel };
  const used = new Set<string>(kind === "follow_up" ? (answer as { sources: string[] }).sources : JSON.stringify(answer).match(/"S\d+"/g)?.map((x) => x.slice(1, -1)) ?? []);
  const sources = built.facts.sources.filter((s) => used.has(s.id) || s.kind === "notes").map((s) => ({ id: s.id, label: s.label, kind: s.kind }));

  return tx(actor, async (c) => {
    const again = await S.leadFacts(c, leadId);
    if ("error" in again) return refuse(again.error);
    await assertCanSpend(c, price);
    if (extra.dedupe && await R.hasDedupe(c.q, c.tenantId, extra.dedupe)) return refuse("Already prepared.");
    const stored: R.Kind = kind === "follow_up" && extra.as === "reply" ? "reply" : kind;
    const row = await R.insert(c.q, c.tenantId, { leadId: facts.lead.id, userId: c.userId, kind: stored, status: kind === "brief" ? "ready" : "draft", content, sources, flags: built.flags, engine: model.engine, credits: price,
      why: extra.why ?? null, dedupe: extra.dedupe ?? null });
    if (price) await Ledger.addEntry(c.q, { tenantId: c.tenantId, delta: -price, reason: `AI assistant: ${KIND_LABEL[kind]} for ${facts.lead.name}`, kind: "usage", actorUserId: c.userId, op: "ai", units: 1 });
    await publish(c.q, { type: "ai.suggestion_created", payload: { suggestionId: row.id, leadId: row.leadId, kind: stored } });
    await audit(c.q, { action: "ai.suggestion_created", targetType: "lead", targetId: row.leadId, ip: meta.ip, userAgent: meta.userAgent,
      metadata: { label: `${extra.dedupe ? "Autopilot" : "Assistant"} ${KIND_LABEL[stored]} for ${facts.lead.name}`, suggestion: row.id, engine: model.engine, credits: price, flagged: built.flags.length } });
    return ok(toSuggestion(row), kind === "brief" ? "Call prep is ready" : kind === "follow_up" ? "Draft ready for your review" : "Summary ready for your review");
  });
}

const Lead = z.object({ leadId: z.string() });

/** Autopilot prepares a draft (or a call brief) on a person's behalf. It waits for them like any other draft. Internal to the ai module. */
export function autopilotDraft(actor: Actor, kind: "brief" | "follow_up", leadId: string, extra: DraftExtra) {
  return generate(actor, { ip: "system", userAgent: "autopilot" }, kind, leadId, undefined, extra);
}
const Notes = z.object({ leadId: z.string(), notes: z.string().max(8000, "Keep notes under 8,000 characters.") });

/** Lead research, talking points, questions and a next action before a call. */
export function prepareCall(actor: Actor, meta: Meta, input: { leadId: string }) {
  return generate(actor, meta, "brief", Lead.parse(input).leadId);
}
/** A follow-up email to the lead, waiting for the rep's approval. */
export function draftFollowUp(actor: Actor, meta: Meta, input: { leadId: string }) {
  return generate(actor, meta, "follow_up", Lead.parse(input).leadId);
}
/** An answer to the lead's latest reply, stored as a reply draft that waits for the rep (it also shows in Autopilot's queue). */
export function draftReply(actor: Actor, meta: Meta, input: { leadId: string }) {
  return generate(actor, meta, "follow_up", Lead.parse(input).leadId, undefined, { as: "reply", why: "Asked for in the Inbox" });
}
/** A summary of pasted meeting notes, with an outcome tag and next step, waiting for the rep's approval. */
export async function summarizeMeeting(actor: Actor, meta: Meta, input: { leadId: string; notes: string }): Promise<Result<Suggestion>> {
  assertCan(actor, "sales.workspace", { tenantId: actor.tenantId });
  const p = Notes.safeParse(input);
  if (!p.success) return { ok: false, error: p.error.issues[0].message, field: "notes" };
  if (!p.data.notes.trim()) return { ok: false, error: "Paste or type your meeting notes first.", field: "notes" };
  return generate(actor, meta, "summary", p.data.leadId, p.data.notes);
}

async function draftFor(c: Ctx, id: string, kind: R.Kind): Promise<R.Row> {
  const parsed = z.string().uuid().safeParse(id);
  const row = parsed.success ? await R.get(c.q, c.tenantId, parsed.data) : null;
  if (!row || row.kind !== kind) return refuse("That draft no longer exists.");
  if (row.userId !== c.userId && !c.isOwner) return refuse("That draft isn’t yours to approve.");
  if (row.status === "approved") return refuse("That draft was already approved.");
  if (row.status === "rejected") return refuse("That draft was rejected. Ask for a new one.");
  return row;
}

const Approve = z.object({
  suggestionId: z.string(),
  subject: z.string().trim().min(1, "Add a subject.").max(150, "Keep the subject under 150 characters."),
  body: z.string().trim().min(1, "Write the email first.").max(5000, "Keep the email under 5,000 characters."),
});

/** The rep approves (and may edit) a follow-up. It's logged on the lead and comes back as an email ready to send from their own mail app. */
export function approveFollowUp(actor: Actor, meta: Meta, input: z.input<typeof Approve>): Promise<Result<{ mailto: string }>> {
  return tx(actor, async (c) => {
    await assertWritable(c.q, c.tenantId, c.isOwner ? "owner" : "team");
    const row = await draftFor(c, input.suggestionId, "follow_up");
    const p = Approve.safeParse(input);
    if (!p.success) { const i = p.error.issues[0]; return refuse(i.message, String(i.path[0])); }
    const f = await S.leadFacts(c, row.leadId);
    if ("error" in f) return refuse(f.error);
    if (f.optedOut) refuse(`${f.lead.name} opted out of contact, so this email can’t be sent.`);
    const allowed = allowedFor(f);
    const subject = scrubDraft(p.data.subject.replace(/\s+/g, " "), allowed).text;
    const body = scrubDraft(p.data.body, allowed).text;
    await S.logActivityIn(c, { leadId: row.leadId, kind: "email", notes: `Follow-up email approved: ${subject}\n\n${body}`.slice(0, 2000) });
    if (!(await R.decide(c.q, c.tenantId, row.id, "approved", c.userId, { ...row.content, approved: { subject, body } }))) refuse("That draft was already approved.");
    const edited = subject !== (row.content as FollowUp).subject || body !== (row.content as FollowUp).body;
    await publish(c.q, { type: "ai.draft_approved", payload: { suggestionId: row.id, leadId: row.leadId, kind: row.kind, via: viaOf(row), edited } });
    await audit(c.q, { action: "ai.draft_approved", targetType: "ai_suggestion", targetId: row.id, ip: meta.ip, userAgent: meta.userAgent,
      metadata: { label: `Approved a follow-up email to ${f.lead.name}`, lead: row.leadId, edited } });
    const enc = encodeURIComponent;
    return ok({ mailto: `mailto:${f.lead.email ? enc(f.lead.email) : ""}?subject=${enc(subject)}&body=${enc(body)}` }, "Approved and logged. Your email app opens with it ready to send.");
  });
}

const ApproveSummary = z.object({
  suggestionId: z.string(),
  summary: z.string().trim().min(1, "Add a summary.").max(2000, "Keep the summary under 2,000 characters."),
  outcome: z.enum(S.OUTCOMES, { message: "Pick an outcome from the list." }).nullable().optional(),
  nextStep: z.string().trim().max(200, "Keep the next step under 200 characters.").optional(),
});

/** The rep approves (and may edit) a meeting summary. It's saved on the lead as a meeting, with the outcome tag and next step. */
export function approveSummary(actor: Actor, meta: Meta, input: z.input<typeof ApproveSummary>): Promise<Result<undefined>> {
  return tx(actor, async (c) => {
    await assertWritable(c.q, c.tenantId, c.isOwner ? "owner" : "team");
    const row = await draftFor(c, input.suggestionId, "summary");
    const p = ApproveSummary.safeParse(input);
    if (!p.success) { const i = p.error.issues[0]; return refuse(i.message, String(i.path[0])); }
    const message = await S.logActivityIn(c, { leadId: row.leadId, kind: "meeting", outcome: p.data.outcome ?? null, notes: p.data.summary, nextStep: p.data.nextStep || undefined });
    if (!(await R.decide(c.q, c.tenantId, row.id, "approved", c.userId, { ...row.content, approved: p.data }))) refuse("That draft was already approved.");
    await publish(c.q, { type: "ai.draft_approved", payload: { suggestionId: row.id, leadId: row.leadId, kind: row.kind, via: viaOf(row), edited: summaryEdited(row.content, p.data.summary) } });
    await audit(c.q, { action: "ai.draft_approved", targetType: "ai_suggestion", targetId: row.id, ip: meta.ip, userAgent: meta.userAgent,
      metadata: { label: "Approved a meeting summary", lead: row.leadId } });
    return ok(undefined, message);
  });
}

/** The rep throws a draft away. Nothing is logged on the lead. */
export function rejectSuggestion(actor: Actor, meta: Meta, input: { suggestionId: string }): Promise<Result<undefined>> {
  return tx(actor, async (c) => {
    const parsed = z.string().uuid().safeParse(input.suggestionId);
    const row = parsed.success ? await R.get(c.q, c.tenantId, parsed.data) : null;
    if (!row || row.kind === "brief") return refuse("That draft no longer exists.");
    const draft = await draftFor(c, row.id, row.kind);
    if (!(await R.decide(c.q, c.tenantId, draft.id, "rejected", c.userId))) refuse("That draft was already decided.");
    await publish(c.q, { type: "ai.draft_rejected", payload: { suggestionId: draft.id, leadId: draft.leadId, kind: draft.kind, via: viaOf(draft) } });
    await audit(c.q, { action: "ai.draft_rejected", targetType: "ai_suggestion", targetId: draft.id, ip: meta.ip, userAgent: meta.userAgent,
      metadata: { label: `Rejected an assistant ${KIND_LABEL[draft.kind]}`, lead: draft.leadId } });
    return ok(undefined, "Draft rejected");
  });
}

// ---------- Reads ----------

/** The lead page's assistant panel: latest of each kind, the hot-lead flag, and which writer is on. Null if the lead isn't this person's. */
export function assistantFor(actor: Actor, leadId: string) {
  return tx(actor, async (c) => {
    const f = await S.leadFacts(c, leadId);
    if ("error" in f) return ok(null);
    const latest = await R.latestFor(c.q, c.tenantId, f.lead.id);
    const pick = (k: R.Kind) => { const r = latest.find((x) => x.kind === k); return r ? toSuggestion(r) : null; };
    const since = Date.now() - 14 * 86400000;
    const h = scoreLead({ lead: f.lead, signals: f.company?.signals ?? [], recent: f.activity.filter((a) => +a.at >= since).map((a) => ({ kind: a.kind, outcome: a.outcome, at: a.at })) });
    return ok({ brief: pick("brief"), followUp: pick("follow_up"), summary: pick("summary"), callSummary: pick("call_summary"), hot: h.score >= HOT_THRESHOLD ? h : null, engine: currentModel().engine });
  });
}

/** A call's AI summary as the Conversations screens show it. */
export type CallSummaryView = { id: string; callId: string; status: R.Status; summary: string; outcome: Summary["outcome"]; nextStep: string };
/**
 * The AI summaries of these calls (pending, draft, approved or rejected), keyed by call. Only summaries this person may
 * see: their own (the owner: the team's), through the same business transaction.
 */
export function callSummariesFor(actor: Actor, callIds: string[]): Promise<Result<CallSummaryView[]>> {
  return tx(actor, async (c) => {
    if (!callIds.length) return ok([]);
    const rows = (await R.recent(c.q, c.tenantId, c.seesTeam ? null : c.userId, 500)).filter((r) => r.kind === "call_summary" && r.callId && callIds.includes(r.callId));
    return ok(rows.map((r) => {
      const ct = (r.content ?? {}) as Partial<Summary> & { approved?: { summary: string; outcome: Summary["outcome"]; nextStep?: string } };
      return { id: r.id, callId: r.callId!, status: r.status, summary: ct.approved?.summary ?? (ct.points ?? []).map((p) => p.text).join(" "), outcome: ct.approved?.outcome ?? ct.outcome ?? null,
        nextStep: ct.approved?.nextStep ?? ct.nextStep ?? "" };
    }));
  });
}
/** Hot leads for My day: the person's own open leads (the owner: everyone's), with the reasons. */
export function hotLeads(actor: Actor) {
  return tx(actor, async (c) => ok(hotList(await S.openLeadSignals(c))));
}

/** Drafts waiting for this person's approval. */
export function waiting(actor: Actor) {
  return tx(actor, async (c) => ok((await R.drafts(c.q, c.tenantId, c.userId)).map((r) => ({ id: r.id, leadId: r.leadId, kind: r.kind, lead: String(r.content.lead ?? ""),
    title: r.kind === "follow_up" ? String(r.content.subject ?? "Follow-up email") : r.kind === "call_summary" ? "Call summary" : "Meeting summary", createdAt: r.createdAt }))));
}

// ---------- Call summaries (after each recorded call, whichever provider carried it) ----------

/** Consumer name for queueing summaries of transcribed calls. */
export const CALL_SUMMARY_CONSUMER = "ai.call-summaries";

/** A call's transcript is in: queue its summary for the rep who made the call. Runs in the business's transaction. */
export async function queueCallSummary(q: Queryable, e: DeliveredEvent): Promise<void> {
  if (e.type !== "call.transcribed") return;
  const p = e.payload as DeliveredEvent<"call.transcribed">["payload"];
  const t = await calling.transcriptFor(q, p.callId);
  if (!t?.leadId || !t.userId) return;
  await R.queueCallSummary(q, e.tenantId!, { leadId: t.leadId, userId: t.userId, callId: p.callId });
}
registerConsumer({ name: CALL_SUMMARY_CONSUMER, types: ["call.transcribed"], handle: queueCallSummary });

/**
 * Scheduled (and right after a demo call): writes each queued call summary from the transcript, with an outcome tag
 * and next step for the rep to confirm. The model is asked outside any transaction; the transcript is untrusted text,
 * cleaned and fenced like pasted notes, and the answer is checked before anyone sees it.
 */
export async function runCallSummaries(max = 10): Promise<{ written: number; skipped: number }> {
  const model = currentModel();
  const queued = await withPlatform({ userId: SYSTEM_USER_ID }, async (q) => (await q.query<{ id: string; tenant_id: string; lead_id: string; user_id: string; call_id: string }>(
    "select id, tenant_id, lead_id, user_id, call_id from ai.suggestions where kind = 'call_summary' and status = 'pending' order by created_at limit $1", [max])).rows);
  let written = 0, skipped = 0;
  for (const s of queued) {
    const pre = await withSystem(s.tenant_id, async (q) => {
      const c: Ctx = { q, tenantId: s.tenant_id, userId: s.user_id, isOwner: true, seesTeam: true };
      const f = await S.leadFacts(c, s.lead_id);
      const t = await calling.transcriptFor(q, s.call_id);
      const price = model.engine === "live" ? (await priceBook(q)).ops.find((o) => o.key === CALL_SUMMARY_OP)?.credits ?? 2 : 0;
      const short = price > 0 && ((await Ledger.spendableBalance(q, s.tenant_id)) < price || !(await aiCapAllows(q, s.tenant_id, price)));
      return "error" in f || !t || short ? null : { facts: f, transcript: t.text, price };
    });
    if (!pre) {
      await withSystem(s.tenant_id, (q) => R.fillCallSummary(q, s.tenant_id, s.id, { status: "rejected", content: { skipped: true }, sources: [], flags: [], engine: model.engine, credits: 0 }));
      skipped++;
      continue;
    }
    const built = buildContext(pre.facts, "summary", pre.transcript, "Call transcript");
    const known = new Set(built.facts.sources.map((x) => x.id));
    let answer: Summary | null = null;
    try { answer = checkAnswer("summary", await ask(model, "sales.call_summary", { tenantId: s.tenant_id, userId: null }, { task: "summary", prompt: built.prompt, facts: built.facts }), known, allowedFor(pre.facts)); }
    catch (e) { console.error(`[ai] call summary failed: ${modelFailure(e).kind}: ${modelFailure(e).message}`); continue; }
    if (!answer) continue; // left pending; tried again on the next run
    const used = new Set<string>(JSON.stringify(answer).match(/"S\d+"/g)?.map((x) => x.slice(1, -1)) ?? []);
    const sources = built.facts.sources.filter((x) => used.has(x.id) || x.kind === "notes").map((x) => ({ id: x.id, label: x.label, kind: x.kind }));
    const content = { ...answer, lead: `${built.facts.lead.name} · ${built.facts.lead.company}`, callId: s.call_id };
    await withSystem(s.tenant_id, async (q) => {
      // Checked again where the charge is made (S-120): the model call can take a minute, and the cap or the balance may
      // have been used up meanwhile. Then the summary stays queued, uncharged, for the next run.
      if (pre.price && ((await Ledger.balance(q, s.tenant_id)) < pre.price || !(await aiCapAllows(q, s.tenant_id, pre.price)))) return;
      if (!(await R.fillCallSummary(q, s.tenant_id, s.id, { status: "draft", content, sources, flags: built.flags, engine: model.engine, credits: pre.price }))) return;
      if (pre.price) await Ledger.addEntry(q, { tenantId: s.tenant_id, delta: -pre.price, reason: `AI assistant: call summary for ${pre.facts.lead.name}`, kind: "usage", actorUserId: null, op: CALL_SUMMARY_OP, units: 1 });
      await publish(q, { type: "ai.suggestion_created", payload: { suggestionId: s.id, leadId: s.lead_id, kind: "call_summary" } });
    });
    written++;
  }
  return { written, skipped };
}

/** The rep confirms (and may edit) a call summary and its outcome tag. Saved on the lead as a note with the outcome. */
export function approveCallSummary(actor: Actor, meta: Meta, input: z.input<typeof ApproveSummary>): Promise<Result<undefined>> {
  return tx(actor, async (c) => {
    await assertWritable(c.q, c.tenantId, c.isOwner ? "owner" : "team");
    const row = await draftFor(c, input.suggestionId, "call_summary");
    const p = ApproveSummary.safeParse(input);
    if (!p.success) { const i = p.error.issues[0]; return refuse(i.message, String(i.path[0])); }
    const message = await S.logActivityIn(c, { leadId: row.leadId, kind: "note", outcome: p.data.outcome ?? null, notes: `Call summary: ${p.data.summary}`.slice(0, 2000), nextStep: p.data.nextStep || undefined });
    if (!(await R.decide(c.q, c.tenantId, row.id, "approved", c.userId, { ...row.content, approved: p.data }))) refuse("That summary was already confirmed.");
    await publish(c.q, { type: "ai.draft_approved", payload: { suggestionId: row.id, leadId: row.leadId, kind: row.kind, via: viaOf(row), edited: summaryEdited(row.content, p.data.summary) } });
    await audit(c.q, { action: "ai.draft_approved", targetType: "ai_suggestion", targetId: row.id, ip: meta.ip, userAgent: meta.userAgent,
      metadata: { label: "Confirmed a call summary", lead: row.leadId, outcome: p.data.outcome ?? "none" } });
    return ok(undefined, message.replace(/^Note logged/, "Call summary saved"));
  });
}
