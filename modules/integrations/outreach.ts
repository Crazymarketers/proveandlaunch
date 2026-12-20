/**
 * Email sequences for feature code: which account serves the business, its sequences, what a rep must see before one
 * starts, and enrolling, pausing, resuming and removing a lead. Every function takes the caller's business
 * transaction and returns our own words, never a provider name, key or token. The opt-out list and this business's
 * bounces and unsubscribes are checked before anything reaches a provider.
 */
import "server-only";
import { randomUUID } from "node:crypto";
import type { Queryable } from "@/shared/db/client";
import { withSystem, withTenant, type TenantContext } from "@/shared/db/tenant";
import { audit } from "@/shared/security/audit";
import { publish } from "@/shared/events/outbox";
import { assertCan, type Actor } from "@/modules/identity/permissions";
import { hashSubject, isEmail, isOptedOut, optedOutAmong } from "@/modules/privacy";
import { getAdapter, isSwitchedOn, listAdapters, resolve, unbound } from "./catalog";
import { invoke, routeFor } from "./call";
import { disconnect, platformAccess, saveConnection } from "./connections";
import { ProviderError } from "./errors";
import { asPlatform, runProviderJob } from "./runtime";
import { linkExternal, setupWebhook } from "./webhooks";
import { prospectKey, WEBHOOK_TOKEN_HEADER } from "./adapters/saleshandy";
import { MOCK_SEQUENCES } from "./adapters/mock-outreach";
import type { ProspectInput, SequenceReadiness, SequenceStep } from "./ports";
import { cleanPartnerKey, KEY_TOO_LONG, MAX_PARTNER_KEY, partnerKeyProblem } from "@/shared/security/partner-key";

/** Which sequence account serves a business: its own, the platform's lent account, demo, or none. */
export type OutreachMode = "own" | "platform" | "demo" | "none";
/** How email sequences work for this business right now. */
export type OutreachStatus = { mode: OutreachMode; needsReconnect: boolean; liveUpdates: boolean };
/** Where a lead is in a sequence. */
export type EnrolmentStatus = "active" | "paused" | "removed" | "finished" | "replied" | "bounced" | "unsubscribed";
/** A lead's enrolment in a sequence. */
export type Enrolment = { sequenceId: string; sequenceName: string; status: EnrolmentStatus; startedAt: Date; lastEventAt: Date | null };

/** The person asked not to be contacted (shared opt-out list). Nothing was sent to any provider. */
export class OutreachRefused extends Error {
  constructor(message: string, public reason: "opted_out" | "blocked" | "no_unsubscribe" | "paused_sequence" | "already" | "no_email" | "not_connected" | "unknown_sequence" | "invalid_steps" | "unsupported") {
    super(message); this.name = "OutreachRefused";
  }
}

/** Business-owned sequencer adapters (real ones, not the demo). */
const sequencers = () => listAdapters().filter((d) => d.key !== "mock" && d.ownership === "tenant" && !!d.ports.outreach);

/** Which account would serve this business's sequences right now. */
export async function outreachStatus(q: Queryable): Promise<OutreachStatus> {
  const route = await routeFor(q, "outreach", "listSequences");
  const live = route.filter((k) => k !== "mock" && resolve("outreach", k));
  if (!live.length) return { mode: "demo", needsReconnect: false, liveUpdates: false };
  for (const key of live) {
    const c = (await q.query<{ status: string; webhook_ok: boolean }>("select status, webhook_ok from integrations.tenant_connections where provider_key = $1", [key])).rows[0];
    if (c?.status === "active") return { mode: "own", needsReconnect: false, liveUpdates: c.webhook_ok };
    if (getAdapter(key)?.platformAccount && (await platformAccess(q, key))) return { mode: "platform", needsReconnect: c?.status === "needs_reconnect", liveUpdates: false };
    if (c?.status === "needs_reconnect") return { mode: "none", needsReconnect: true, liveUpdates: false };
  }
  return { mode: "none", needsReconnect: false, liveUpdates: false };
}

async function usable(q: Queryable) {
  const s = await outreachStatus(q);
  if (s.mode === "none") throw new OutreachRefused(s.needsReconnect ? "The email sequence account needs to be connected again. Ask your owner to reconnect it in Company settings."
    : "Email sequences aren’t connected yet. Ask your owner to connect them in Company settings.", "not_connected");
  return s;
}

type DemoRow = { sequence_id: string; name: string; active: boolean; steps: SequenceStep[] };
/** This business's own copies of its demo sequences (renamed, re-stepped or new). */
const demoRows = async (q: Queryable) =>
  (await q.query<DemoRow>("select sequence_id, name, active, steps from integrations.demo_sequences order by updated_at")).rows;

/** The business's sequences from its sequencer. On the demo sequencer, the business's own edits and new ones are included. */
export async function listSequences(q: Queryable): Promise<{ id: string; name: string; active: boolean }[]> {
  await usable(q);
  const r = await invoke(q, "outreach", "listSequences", [], { payload: {} });
  const list = r.value.map((s) => ({ id: s.id, name: s.name || "Untitled sequence", active: s.active }));
  if (r.providerKey !== "mock") return list;
  const own = new Map((await demoRows(q)).map((d) => [d.sequence_id, d]));
  const merged = list.map((s) => { const d = own.get(s.id); return d ? { id: s.id, name: d.name, active: d.active } : s; });
  for (const d of own.values()) if (!list.some((s) => s.id === d.sequence_id)) merged.push({ id: d.sequence_id, name: d.name, active: d.active });
  return merged;
}

/** Whether a sequence is ready to enrol leads into. */
export async function readiness(q: Queryable, sequenceId: string): Promise<SequenceReadiness> {
  const s = await usable(q);
  const id = sequenceId.slice(0, 200);
  // A sequence the business made on the demo sequencer: the demo sender's sample limits, with the unsubscribe link.
  if (s.mode === "demo" && !MOCK_SEQUENCES.some((m) => m.id === id) && (await demoRows(q)).some((d) => d.sequence_id === id))
    return { mailboxes: 2, dailyLimit: 80, remainingToday: 64, unsubscribeLink: true };
  return (await invoke(q, "outreach", "sequenceReadiness", [id], { payload: {} })).value;
}

// ---------- Sequence steps (the editor, 3.15) ----------

/** Where a business's sequence steps are edited: here on the demo sequencer, here through its sequencer, or only in its sequencer's own app. */
export type StepEditing = "demo" | "live" | "none";
/** The editor's limits. */
export const STEP_LIMITS = { maxSteps: 12, maxDay: 90, maxChars: 2000, maxName: 120 } as const;
/** The merge fields a step may use; the sequencer fills them in for each person. */
export const MERGE_FIELDS = ["first name", "company", "signal", "rep name"] as const;

/**
 * Checks a sequence's steps before anything is saved, and returns what's wrong in words for the person, or null.
 * Days run in order from day 0; each message has words and only known merge fields; and the first text step tells the
 * person how to stop texts ("Reply STOP to opt out"), as every first text must.
 */
export function checkSteps(steps: SequenceStep[]): string | null {
  if (!steps.length) return "Add at least one step.";
  if (steps.length > STEP_LIMITS.maxSteps) return `A sequence can have at most ${STEP_LIMITS.maxSteps} steps.`;
  let last = 0;
  for (const [i, x] of steps.entries()) {
    const n = i + 1;
    if (!["email", "call", "text"].includes(x.channel)) return `Step ${n}: pick email, call or text message.`;
    if (!Number.isInteger(x.day) || x.day < 0 || x.day > STEP_LIMITS.maxDay) return `Step ${n}: the day must be a whole number from 0 to ${STEP_LIMITS.maxDay}.`;
    if (x.day < last) return `Step ${n} is on day ${x.day}, before the step above it (day ${last}). Put the steps in order.`;
    last = x.day;
    const text = x.message.trim();
    if (!text) return `Step ${n} needs a message.`;
    if (text.length > STEP_LIMITS.maxChars) return `Step ${n} is too long. Keep it under ${STEP_LIMITS.maxChars.toLocaleString("en")} characters.`;
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(text)) return `Step ${n} has characters that can’t be sent. Retype it.`;
    for (const m of text.matchAll(/\[([^\]]{1,40})\]/g)) {
      if (!(MERGE_FIELDS as readonly string[]).includes(m[1].trim().toLowerCase())) return `Step ${n} uses [${m[1]}], which isn’t a merge field. Use ${MERGE_FIELDS.map((f) => `[${f}]`).join(", ")}.`;
    }
  }
  const firstText = steps.find((x) => x.channel === "text");
  if (firstText && !/reply\s+stop/i.test(firstText.message)) return "The first text message must say “Reply STOP to opt out.”";
  return null;
}

/** Whether this business's sequence steps can be edited here, and through what. */
export async function stepEditing(q: Queryable): Promise<StepEditing> {
  const s = await usable(q);
  if (s.mode === "demo") return "demo";
  const route = await routeFor(q, "outreach", "listSteps");
  const live = route.some((k) => k !== "mock" && typeof resolve("outreach", k)?.listSteps === "function" && typeof resolve("outreach", k)?.saveSteps === "function");
  return live ? "live" : "none";
}

const known = async (q: Queryable, sequenceId: string) => {
  const seq = (await listSequences(q)).find((x) => x.id === sequenceId);
  if (!seq) throw new OutreachRefused("That sequence no longer exists.", "unknown_sequence");
  return seq;
};
const clean = (steps: SequenceStep[]): SequenceStep[] => steps.map((x) => ({ day: x.day, channel: x.channel, message: x.message.trim() }));

/** A sequence's steps, or null when they're only visible in the sequencer's own app. */
export async function sequenceSteps(q: Queryable, sequenceId: string): Promise<{ editing: StepEditing; steps: SequenceStep[] | null }> {
  const editing = await stepEditing(q);
  const id = sequenceId.slice(0, 200);
  if (editing === "none") return { editing, steps: null };
  if (editing === "demo") {
    const own = (await demoRows(q)).find((d) => d.sequence_id === id);
    if (own) return { editing, steps: own.steps };
    if (!MOCK_SEQUENCES.some((m) => m.id === id)) throw new OutreachRefused("That sequence no longer exists.", "unknown_sequence");
  }
  return { editing, steps: (await invoke(q, "outreach", "listSteps", [id], { payload: {} })).value };
}

/**
 * Replaces a sequence's steps (and, on the demo sequencer, its name). Checked first (checkSteps); written to the
 * business's sequencer, or kept for the business on the demo one. The caller checks permission and writes the audit.
 */
export async function saveSequenceSteps(q: Queryable, p: { sequenceId: string; steps: SequenceStep[]; name?: string; userId: string }): Promise<void> {
  const problem = checkSteps(p.steps);
  if (problem) throw new OutreachRefused(problem, "invalid_steps");
  const editing = await stepEditing(q);
  if (editing === "none") throw new OutreachRefused("Your email sequencer doesn’t let us change steps from here. Edit them in the sequencer’s own app.", "unsupported");
  const seq = await known(q, p.sequenceId);
  const steps = clean(p.steps);
  if (editing === "live") {
    await invoke(q, "outreach", "saveSteps", [seq.id, steps], { payload: {} });
    return;
  }
  const name = (p.name ?? seq.name).trim().slice(0, STEP_LIMITS.maxName) || seq.name;
  await q.query(`insert into integrations.demo_sequences(tenant_id, sequence_id, name, active, steps, updated_by) values (app.current_tenant(), $1, $2, $3, $4::jsonb, $5)
    on conflict (tenant_id, sequence_id) do update set name = excluded.name, steps = excluded.steps, updated_by = excluded.updated_by, updated_at = now()`,
    [seq.id, name, seq.active, JSON.stringify(steps), p.userId]);
}

/** Pauses or turns on a sequence the business made on the demo sequencer (live sequences are switched in the sequencer). */
export async function setDemoSequenceActive(q: Queryable, p: { sequenceId: string; active: boolean; userId: string }): Promise<void> {
  if ((await stepEditing(q)) !== "demo") throw new OutreachRefused("Turn sequences on or off in your sequencer’s own app.", "unsupported");
  const seq = await known(q, p.sequenceId);
  const steps = (await sequenceSteps(q, seq.id)).steps ?? [];
  await q.query(`insert into integrations.demo_sequences(tenant_id, sequence_id, name, active, steps, updated_by) values (app.current_tenant(), $1, $2, $3, $4::jsonb, $5)
    on conflict (tenant_id, sequence_id) do update set active = excluded.active, updated_by = excluded.updated_by, updated_at = now()`,
    [seq.id, seq.name, p.active, JSON.stringify(steps), p.userId]);
}

/** Starts a new sequence with one email step, paused until its owner turns it on. */
export async function createSequence(q: Queryable, p: { name: string; userId: string }): Promise<{ id: string; name: string; active: boolean }> {
  const name = p.name.trim();
  if (!name || name.length > STEP_LIMITS.maxName) throw new OutreachRefused(`Give the sequence a name of up to ${STEP_LIMITS.maxName} characters.`, "invalid_steps");
  const editing = await stepEditing(q);
  if (editing === "demo") {
    const id = `demo-${randomUUID().slice(0, 8)}`;
    const first: SequenceStep[] = [{ day: 0, channel: "email", message: "Hi [first name], " }];
    await q.query(`insert into integrations.demo_sequences(tenant_id, sequence_id, name, active, steps, updated_by) values (app.current_tenant(), $1, $2, false, $3::jsonb, $4)`,
      [id, name, JSON.stringify(first), p.userId]);
    return { id, name, active: false };
  }
  const route = await routeFor(q, "outreach", "createSequence");
  if (!route.some((k) => k !== "mock" && typeof resolve("outreach", k)?.createSequence === "function"))
    throw new OutreachRefused("Create new sequences in your sequencer’s own app. They show here as soon as they exist.", "unsupported");
  const s = (await invoke(q, "outreach", "createSequence", [name], { payload: {} })).value;
  return { id: s.id, name: s.name, active: s.active };
}

/** Every enrolment in the business (newest first), for the Enrollments tab and the library's numbers. */
export async function allEnrolments(q: Queryable, limit = 500): Promise<(Enrolment & { leadId: string })[]> {
  return (await q.query<EnrolRow & { lead_id: string }>(`select ${ENROL_COLS}, lead_id from integrations.outreach_enrolments order by created_at desc limit $1`, [Math.min(Math.max(limit, 1), 2000)]))
    .rows.map((r) => ({ ...toEnrolment(r), leadId: r.lead_id }));
}

/** True when this address bounced or unsubscribed from any of this business's sequences: it is never enrolled again. */
export async function isBlocked(q: Queryable, email: string): Promise<boolean> {
  if (!isEmail(email)) return false;
  return !!(await q.query("select 1 from integrations.outreach_enrolments where subject_hash = $1 and status in ('bounced','unsubscribed') limit 1", [hashSubject("email", email)])).rows[0];
}

const ENROL_COLS = "sequence_id, sequence_name, status, created_at, last_event_at";
type EnrolRow = { sequence_id: string; sequence_name: string; status: EnrolmentStatus; created_at: Date; last_event_at: Date | null };
const toEnrolment = (r: EnrolRow): Enrolment => ({ sequenceId: r.sequence_id, sequenceName: r.sequence_name, status: r.status, startedAt: r.created_at, lastEventAt: r.last_event_at });

/** A lead's enrolments, newest first. */
export async function enrolmentsFor(q: Queryable, leadId: string): Promise<Enrolment[]> {
  return (await q.query<EnrolRow>(`select ${ENROL_COLS} from integrations.outreach_enrolments where lead_id = $1 order by created_at desc limit 20`, [leadId])).rows.map(toEnrolment);
}

/**
 * Pushes the person to the business's sequencer and enrols them in the chosen sequence. Refuses (before any provider call)
 * anyone on the opt-out list or who bounced or unsubscribed here, and any sequence whose emails carry no unsubscribe link.
 */
export async function enrol(q: Queryable, p: { leadId: string; prospect: ProspectInput; sequenceId: string; userId: string }): Promise<Enrolment> {
  const email = p.prospect.email.trim().toLowerCase();
  if (!isEmail(email)) throw new OutreachRefused("Reveal a valid email for this person first.", "no_email");
  if (await isOptedOut(q, { email })) throw new OutreachRefused("This person asked not to be contacted.", "opted_out");
  if (await isBlocked(q, email)) throw new OutreachRefused("This address bounced or unsubscribed before, so it can’t be added to any sequence.", "blocked");
  const sequenceId = p.sequenceId.trim().slice(0, 200);
  const current = (await q.query<{ status: string }>("select status from integrations.outreach_enrolments where lead_id = $1 and sequence_id = $2", [p.leadId, sequenceId])).rows[0];
  if (current && (current.status === "active" || current.status === "paused")) throw new OutreachRefused("This lead is already in that sequence.", "already");
  const seq = (await listSequences(q)).find((s) => s.id === sequenceId);
  if (!seq) throw new OutreachRefused("That sequence no longer exists. Pick another.", "unknown_sequence");
  if (!seq.active) throw new OutreachRefused("That sequence is paused, so nothing would send. Pick an active one.", "paused_sequence");
  const ready = await readiness(q, sequenceId);
  if (!ready.unsubscribeLink) throw new OutreachRefused("That sequence has no unsubscribe link. Every email needs one, so it can’t start until the owner adds it.", "no_unsubscribe");

  const pushed = await invoke(q, "outreach", "upsertProspect", [{ ...p.prospect, email }], { payload: { leadId: p.leadId } });
  const key = pushed.providerKey;
  await linkExternal(q, { providerKey: key, externalId: pushed.value.externalId, entity: "lead", ourId: p.leadId, subject: { email } });
  // Webhooks carry only the address: link its fingerprint too, so events find this lead.
  await linkExternal(q, { providerKey: key, externalId: prospectKey(email), entity: "lead", ourId: p.leadId, subject: { email } });
  await invoke(q, "outreach", "addToSequence", [pushed.value.externalId, sequenceId], { only: key, payload: { leadId: p.leadId } });
  const r = (await q.query<EnrolRow>(`insert into integrations.outreach_enrolments(tenant_id, lead_id, provider_key, external_id, sequence_id, sequence_name, subject_hash, status, created_by)
    values (app.current_tenant(), $1, $2, $3, $4, $5, $6, 'active', $7)
    on conflict (tenant_id, lead_id, provider_key, sequence_id) do update set external_id = excluded.external_id, sequence_name = excluded.sequence_name, status = 'active',
      created_by = excluded.created_by, created_at = now(), updated_at = now(), last_event_at = null, polled_at = null
    returning ${ENROL_COLS}`, [p.leadId, key, pushed.value.externalId, sequenceId, seq.name.slice(0, 200), hashSubject("email", email), p.userId])).rows[0];
  await publish(q, { type: "sequence.enrolled", payload: { leadId: p.leadId, sequenceId } });
  return toEnrolment(r);
}

type Change = "pause" | "resume" | "remove";
const OP = { pause: "pauseProspect", resume: "resumeProspect", remove: "removeProspect" } as const;
const NEXT: Record<Change, EnrolmentStatus> = { pause: "paused", resume: "active", remove: "removed" };
const FROM: Record<Change, EnrolmentStatus[]> = { pause: ["active"], resume: ["paused"], remove: ["active", "paused"] };
const EVENT = { pause: "sequence.paused", resume: "sequence.resumed", remove: "sequence.removed" } as const;

/** Pauses, resumes or removes a lead in one sequence. Resuming checks the opt-out list and this business's blocks again. */
export async function changeEnrolment(q: Queryable, p: { leadId: string; sequenceId: string; change: Change; email?: string | null }): Promise<Enrolment> {
  const row = (await q.query<EnrolRow & { provider_key: string; external_id: string; subject_hash: string }>(
    `select ${ENROL_COLS}, provider_key, external_id, subject_hash from integrations.outreach_enrolments where lead_id = $1 and sequence_id = $2 for update`, [p.leadId, p.sequenceId])).rows[0];
  if (!row) throw new OutreachRefused("This lead isn’t in that sequence.", "unknown_sequence");
  if (!FROM[p.change].includes(row.status)) {
    if (row.status === NEXT[p.change]) return toEnrolment(row);
    throw new OutreachRefused(`This sequence has already ${row.status === "removed" ? "been stopped" : `ended (${row.status})`}.`, "already");
  }
  if (p.change === "resume") {
    if (p.email && (await isOptedOut(q, { email: p.email }))) throw new OutreachRefused("This person asked not to be contacted.", "opted_out");
    if ((await q.query("select 1 from integrations.outreach_enrolments where subject_hash = $1 and status in ('bounced','unsubscribed') limit 1", [row.subject_hash])).rows[0])
      throw new OutreachRefused("This address bounced or unsubscribed, so it can’t be emailed again.", "blocked");
  }
  await invoke(q, "outreach", OP[p.change], [row.external_id, row.sequence_id], { only: row.provider_key, payload: { leadId: p.leadId } });
  const r = (await q.query<EnrolRow>(`update integrations.outreach_enrolments set status = $3, updated_at = now() where lead_id = $1 and sequence_id = $2 returning ${ENROL_COLS}`,
    [p.leadId, p.sequenceId, NEXT[p.change]])).rows[0];
  await publish(q, { type: EVENT[p.change], payload: { leadId: p.leadId, sequenceId: p.sequenceId } });
  return toEnrolment(r);
}

// ---------- The owner's own account (Company settings) ----------

/** The business's sequencer connection as the settings screen shows it. */
export type SequencerConnection = { providerKey: string; providerName: string; connected: boolean; label: string; status: "active" | "needs_reconnect" | "disconnected" | "none";
  liveUpdates: boolean; lastEventAt: Date | null; switchedOn: boolean; lentPlatformAccount: boolean };

/**
 * For the owner's Company settings only: their own sequencer account, which is the one place a business sees the
 * provider's name (they enter their own key there). Never any secret.
 */
export async function sequencerConnections(q: Queryable): Promise<SequencerConnection[]> {
  const out: SequencerConnection[] = [];
  for (const d of sequencers()) {
    const c = (await q.query<{ account_label: string; status: SequencerConnection["status"]; webhook_ok: boolean; webhook_last_event_at: Date | null }>(
      "select account_label, status, webhook_ok, webhook_last_event_at from integrations.tenant_connections where provider_key = $1", [d.key])).rows[0];
    const name = d.displayName ?? d.key;
    out.push({ providerKey: d.key, providerName: name, connected: c?.status === "active", label: c?.status === "disconnected" ? "" : c?.account_label ?? "",
      status: c?.status ?? "none", liveUpdates: !!c?.webhook_ok, lastEventAt: c?.webhook_last_event_at ?? null, switchedOn: isSwitchedOn(d),
      lentPlatformAccount: !!(d.platformAccount && (await platformAccess(q, d.key))) });
  }
  return out;
}

/** Connected (and whether live updates work), or why not. */
export type ConnectResult = { ok: true; message: string; liveUpdates: boolean } | { ok: false; error: string; field?: "apiKey" };

/** A public https address the provider can deliver to (not this computer). */
const publicBase = () => { const u = process.env.APP_URL ?? ""; return /^https:\/\/(?!localhost|127\.|\[::1\])[^/]+/i.test(u) ? u.replace(/\/+$/, "") : null; };

/**
 * Owner: connects the business's own sequencer with their API key. The key is checked with the provider first, then
 * stored encrypted for this business only; then a private webhook address and token are made and registered with the
 * provider. If that last step fails, activity is polled on a schedule instead. Audited.
 */
export async function connectSequencer(actor: Actor, input: { providerKey: string; apiKey: string }): Promise<ConnectResult> {
  assertCan(actor, "integrations.connect", { tenantId: actor.tenantId });
  const def = getAdapter(input.providerKey);
  if (!def || def.ownership !== "tenant" || !def.ports.outreach) return { ok: false, error: "That isn’t an email sequence service we connect to." };
  // Same rule as the console's partner keys: spaces and line breaks removed, 16 to 16,384 visible characters.
  if (typeof input.apiKey !== "string" || input.apiKey.length > MAX_PARTNER_KEY * 4) return { ok: false, error: KEY_TOO_LONG, field: "apiKey" };
  const apiKey = cleanPartnerKey(input.apiKey);
  const problem = partnerKeyProblem(apiKey);
  if (problem) return { ok: false, error: problem, field: "apiKey" };
  const ctx: TenantContext = { tenantId: actor.tenantId!, userId: actor.userId, role: "owner" };
  const impl = unbound("outreach", def.key)!;
  const call = <T>(op: string, fn: (signal: AbortSignal) => Promise<T>) =>
    runProviderJob(def.key, { tenantId: ctx.tenantId, userId: ctx.userId }, op, {}, fn, undefined, { accountScoped: true });

  try { await call("verifyKey", (signal) => impl.listSequences({ signal, token: apiKey })); }
  catch (e) {
    if (e instanceof ProviderError && e.kind === "auth") return { ok: false, error: "That key was refused. Copy it again from your account’s API settings.", field: "apiKey" };
    return { ok: false, error: "We couldn’t reach the service to check the key. Nothing was saved. Try again in a minute." };
  }
  const hook = await withTenant(ctx, async (q) => {
    await saveConnection(q, actor, { providerKey: def.key, accountLabel: `Key ending ${apiKey.slice(-4)}`, accessToken: apiKey, scopes: [] });
    await q.query("update integrations.tenant_connections set webhook_external_id = null, webhook_ok = false, webhook_checked_at = null where provider_key = $1", [def.key]);
    return setupWebhook(q, actor, def.key);
  });
  // Registered after the connection is saved, so the provider's test delivery reaches an address that exists.
  const base = publicBase();
  let healthy = false, hookId: string | null = null;
  if (base) {
    try {
      hookId = (await call("registerWebhook", (signal) => impl.registerWebhook(`${base}${hook.path}`, { [WEBHOOK_TOKEN_HEADER]: hook.secret }, { signal, token: apiKey }))).id;
      healthy = await call("webhookHealthy", (signal) => impl.webhookHealthy(hookId!, { signal, token: apiKey })).catch(() => false);
    } catch { /* polled instead */ }
  }
  await withTenant(ctx, async (q) => {
    await q.query("update integrations.tenant_connections set webhook_external_id = $2, webhook_ok = $3, webhook_checked_at = now() where provider_key = $1", [def.key, hookId, healthy]);
    await audit(q, { action: "integration.webhook_registered", targetType: "provider", targetId: def.key, metadata: { registered: !!hookId, healthy } });
  });
  return { ok: true, liveUpdates: healthy,
    message: healthy ? "Connected. Sends, opens, clicks and replies will appear on each lead as they happen."
      : "Connected. Live updates aren’t on yet, so we’ll check for new activity every 15 minutes." };
}

/** Owner: forgets the key (ciphertext wiped). The provider keeps its copy of the webhook until it's deleted there. */
export async function disconnectSequencer(q: Queryable, actor: Actor, providerKey: string): Promise<void> {
  if (!sequencers().some((d) => d.key === providerKey)) throw new Error("That isn’t an email sequence service we connect to.");
  await q.query("update integrations.tenant_connections set webhook_external_id = null, webhook_ok = false where provider_key = $1", [providerKey]);
  await disconnect(q, actor, providerKey);
}

// ---------- The platform's own account, lent by the super admin ----------

/** Super admin console: per sequencer, whether this business has its own account connected and whether the platform's is lent. */
export async function sequencersForBusiness(q: Queryable, tenantId: string): Promise<{ providerKey: string; providerName: string; own: string; lent: boolean; clientId: string | null }[]> {
  const out = [];
  for (const d of sequencers().filter((x) => x.platformAccount)) {
    const own = (await q.query<{ status: string }>("select status from integrations.tenant_connections where tenant_id = $1 and provider_key = $2", [tenantId, d.key])).rows[0]?.status ?? "none";
    const a = (await q.query<{ client_id: string | null }>("select client_id from integrations.outreach_platform_access where tenant_id = $1 and provider_key = $2", [tenantId, d.key])).rows[0];
    out.push({ providerKey: d.key, providerName: d.displayName ?? d.key, own, lent: !!a, clientId: a?.client_id ?? null });
  }
  return out;
}

/** Super admin: lets a business use the platform's sequencer account, limited to one of its sub-accounts ("clients"). Audited. */
export async function lendPlatformAccount(q: Queryable, actor: Actor, p: { tenantId: string; providerKey: string; clientId: string | null }): Promise<void> {
  assertCan(actor, "integrations.manage");
  const def = getAdapter(p.providerKey);
  if (!def?.platformAccount) throw new Error("That provider has no platform account to lend.");
  const clientId = p.clientId?.trim() ? p.clientId.trim().slice(0, 100) : null;
  if (clientId && !/^[A-Za-z0-9_-]{2,100}$/.test(clientId)) throw new Error("A client id is letters, numbers, - and _ only.");
  await q.query(`insert into integrations.outreach_platform_access(tenant_id, provider_key, client_id, enabled_by) values ($1,$2,$3,$4)
    on conflict (tenant_id) do update set provider_key = excluded.provider_key, client_id = excluded.client_id, enabled_by = excluded.enabled_by, enabled_at = now()`,
    [p.tenantId, def.key, clientId, actor.userId]);
  await audit(q, { action: "integration.platform_account_lent", targetType: "business", targetId: p.tenantId, tenantId: p.tenantId, metadata: { providerKey: def.key, clientId } });
}

/** Super admin: stops lending the platform's sequencer account to a business. */
export async function withdrawPlatformAccount(q: Queryable, actor: Actor, p: { tenantId: string }): Promise<void> {
  assertCan(actor, "integrations.manage");
  const r = await q.query<{ provider_key: string }>("delete from integrations.outreach_platform_access where tenant_id = $1 returning provider_key", [p.tenantId]);
  if (r.rows[0]) await audit(q, { action: "integration.platform_account_withdrawn", targetType: "business", targetId: p.tenantId, tenantId: p.tenantId, metadata: { providerKey: r.rows[0].provider_key } });
}

// ---------- The shared opt-out list reaches sequences already running ----------

/**
 * Rulebook 2: anyone who opts out is never contacted again by any business. A sequencer sends on its own schedule, so an
 * opt-out recorded anywhere (the public opt-out page, STOP to a text, an unsubscribe in another business's sequencer, a
 * deletion, the console) must also stop sequences already running for that person in every business. Scheduled. A
 * sequencer that is down is tried again on the next run; one that no longer knows the prospect isn't sending to them.
 */
export async function stopOptedOutEnrolments(max = 200): Promise<{ stopped: number; failed: number }> {
  type Row = { tenant_id: string; lead_id: string; provider_key: string; external_id: string; sequence_id: string; subject_hash: string };
  const running = await asPlatform(async (q) => (await q.query<Row>(`select tenant_id, lead_id, provider_key, external_id, sequence_id, subject_hash
    from integrations.outreach_enrolments where status in ('active','paused') order by updated_at limit 5000`)).rows);
  const hits: Row[] = [];
  for (let i = 0; i < running.length && hits.length < max; i += 500) {
    const chunk = running.slice(i, i + 500);
    const out = await asPlatform((q) => optedOutAmong(q, chunk.map((r) => r.subject_hash)));
    hits.push(...chunk.filter((r) => out.has(r.subject_hash)));
  }
  let stopped = 0, failed = 0;
  for (const r of hits.slice(0, max)) {
    try {
      await withSystem(r.tenant_id, async (q) => {
        try { await invoke(q, "outreach", "removeProspect", [r.external_id, r.sequence_id], { only: r.provider_key, payload: { reason: "opted_out" } }); }
        catch (e) { if (!(e instanceof ProviderError && e.kind === "bad_request")) throw e; }
        const done = await q.query(`update integrations.outreach_enrolments set status = 'unsubscribed', updated_at = now()
          where lead_id = $1 and provider_key = $2 and sequence_id = $3 and status in ('active','paused')`, [r.lead_id, r.provider_key, r.sequence_id]);
        if (done.rowCount) await publish(q, { type: "sequence.removed", payload: { leadId: r.lead_id, sequenceId: r.sequence_id } });
      });
      stopped++;
    } catch (e) {
      failed++;
      console.warn(JSON.stringify({ level: "warn", msg: "couldn't stop a sequence for someone who opted out; retrying next run", error: (e as Error).message.slice(0, 120) }));
    }
  }
  return { stopped, failed };
}
