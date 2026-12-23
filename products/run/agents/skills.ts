/**
 * The skills registry: versioned, reusable abilities that every industry pack is assembled from (blueprint section 5).
 *
 * A skill says what it needs (inputs and the business's connections), what it produces (outputs), how risky it is, and
 * which actions it can take. Each action has a class (./types.ts) that caps how far its autonomy can go, a channel, and
 * whether it sends something to a person. A published version never changes: a fix is a new version, so an agent hired
 * on `recall@1.0.0` keeps behaving the same until it is moved on deliberately. Industry packs (Stage 4) name skills by
 * key and version; the marketplace manager reads them from here.
 *
 * Skills do no I/O themselves. The department head (./orchestrator.ts) turns their actions into tasks, and every task's
 * tool call goes through the policy check and the autonomy engine first.
 */

import { z } from "zod";
import type { ActionClass, Channel, Risk, Sensitivity } from "./types";

/** The business systems a skill can need. Onboarding asks for these in plain words ("What phone system do you use?"). */
export const CONNECTIONS = ["phone_system", "texting", "mailbox", "calendar", "practice_system", "reviews_profile", "payments"] as const;
/** One kind of connection. */
export type Connection = (typeof CONNECTIONS)[number];

/** One thing a skill can do. `tool` names the adapter call Stage 3 wires (for example `sms.send`). */
export type SkillAction = {
  key: string;
  label: string;
  class: ActionClass;
  channel: Channel | null;
  /** Sends something to a person outside the business (a text, a call, an email). */
  sends: boolean;
  risk: Risk;
  tool: string;
  /** The most sensitive data this action usually carries; the task can add more. */
  data: readonly Sensitivity[];
};

/** A versioned skill. Versions are semver strings; a published version is frozen. */
export type Skill = {
  key: string;
  version: string;
  name: string;
  summary: string;
  inputs: z.ZodType<Record<string, unknown>>;
  outputs: z.ZodType<Record<string, unknown>>;
  requiredConnections: readonly Connection[];
  risk: Risk;
  actions: readonly SkillAction[];
  /** The task the department head schedules every planning cycle for this skill, if any. */
  standing: { action: string; label: string } | null;
};

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const KEY = /^[a-z][a-z0-9_]{1,39}$/;
const registry = new Map<string, Skill>();

/** Compares two semver strings: negative when a is older. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number), pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

/**
 * Adds a skill version to the registry and freezes it. Refuses a bad key or version, a version that already exists
 * (published versions never change), an action whose key repeats, and a standing task that isn't one of its actions.
 */
export function defineSkill(s: Skill): Skill {
  if (!KEY.test(s.key)) throw new Error(`Skill key "${s.key}" must be lowercase letters, digits and underscores`);
  if (!SEMVER.test(s.version)) throw new Error(`Skill ${s.key} version "${s.version}" must look like 1.0.0`);
  const id = `${s.key}@${s.version}`;
  if (registry.has(id)) throw new Error(`${id} is already published; publish a new version instead`);
  const keys = new Set<string>();
  for (const a of s.actions) {
    if (!KEY.test(a.key) || keys.has(a.key)) throw new Error(`${id}: action "${a.key}" is invalid or repeated`);
    keys.add(a.key);
  }
  if (s.standing && !keys.has(s.standing.action)) throw new Error(`${id}: standing task "${s.standing.action}" isn't one of its actions`);
  const frozen = Object.freeze({ ...s, requiredConnections: Object.freeze([...s.requiredConnections]), actions: Object.freeze(s.actions.map((a) => Object.freeze({ ...a, data: Object.freeze([...a.data]) }))) });
  registry.set(id, frozen);
  return frozen;
}

/** A skill by key: the given version, or the newest when no version is given. Undefined when there is none. */
export function getSkill(key: string, version?: string): Skill | undefined {
  if (version) return registry.get(`${key}@${version}`);
  let best: Skill | undefined;
  for (const s of registry.values()) if (s.key === key && (!best || compareVersions(s.version, best.version) > 0)) best = s;
  return best;
}

/** Every skill's newest version, sorted by key (for the marketplace manager and tests). */
export function listSkills(): Skill[] {
  const keys = [...new Set([...registry.values()].map((s) => s.key))].sort();
  return keys.map((k) => getSkill(k)!);
}

/** One action of a skill version, or undefined. */
export function getAction(skill: Skill, action: string): SkillAction | undefined {
  return skill.actions.find((a) => a.key === action);
}

/** Checks a task's input against the skill's input schema. Returns the parsed input or a plain error. */
export function checkInputs(skill: Skill, input: unknown): { ok: true; input: Record<string, unknown> } | { ok: false; error: string } {
  const r = skill.inputs.safeParse(input ?? {});
  return r.success ? { ok: true, input: r.data } : { ok: false, error: r.error.issues[0]?.message ?? "That input isn't valid" };
}

// ─── The shared catalogue, version 1.0.0 ───────────────────────────────────────────────────────────────────────────
// Short text limits keep inputs small; references (refs) point at records the business's systems hold, never copies.

const ref = z.string().min(1).max(200);
const note = z.string().max(1000);
const when = z.string().datetime({ offset: true });

defineSkill({
  key: "receptionist", version: "1.0.0", name: "Receptionist",
  summary: "Answers calls, texts and chats, takes messages and books or routes callers.",
  inputs: z.object({ conversationRef: ref.optional(), reason: note.optional() }).strict(),
  outputs: z.object({ summary: note, nextStep: note.optional() }).strict(),
  requiredConnections: ["phone_system"], risk: "medium",
  actions: [
    { key: "answer", label: "Answer a caller or message", class: "message", channel: "phone", sends: true, risk: "medium", tool: "voice.answer", data: ["personal"] },
    { key: "take_message", label: "Take a message for the team", class: "record_update", channel: "system", sends: false, risk: "low", tool: "notes.create", data: ["personal"] },
    { key: "summarise", label: "Summarise a conversation", class: "report", channel: null, sends: false, risk: "low", tool: "memory.write", data: ["personal"] },
  ],
  standing: null,
});

defineSkill({
  key: "scheduling", version: "1.0.0", name: "Scheduling and waitlist",
  summary: "Finds open slots, books, reschedules and offers freed-up slots to the waitlist.",
  inputs: z.object({ appointmentRef: ref.optional(), windowDays: z.number().int().min(1).max(60).default(14) }).strict(),
  outputs: z.object({ booked: z.number().int().min(0), offered: z.number().int().min(0) }).strict(),
  requiredConnections: ["calendar", "texting"], risk: "medium",
  actions: [
    { key: "find_gaps", label: "Find open slots and cancellations", class: "read", channel: "calendar", sends: false, risk: "low", tool: "calendar.free_slots", data: ["internal"] },
    { key: "offer_slot", label: "Offer a freed slot to the waitlist", class: "message", channel: "sms", sends: true, risk: "medium", tool: "sms.send", data: ["personal"] },
    { key: "book", label: "Book or move an appointment", class: "booking", channel: "calendar", sends: false, risk: "medium", tool: "calendar.book", data: ["personal"] },
  ],
  standing: { action: "find_gaps", label: "Look for open slots to fill" },
});

defineSkill({
  key: "recall", version: "1.0.0", name: "Recall and reactivation",
  summary: "Finds customers or patients who are overdue and invites them back.",
  inputs: z.object({ overdueMonths: z.number().int().min(1).max(36).default(6), at: when.optional() }).strict(),
  outputs: z.object({ found: z.number().int().min(0), invited: z.number().int().min(0) }).strict(),
  requiredConnections: ["practice_system", "texting"], risk: "medium",
  actions: [
    { key: "find_overdue", label: "Find overdue customers", class: "read", channel: "system", sends: false, risk: "low", tool: "records.search", data: ["personal"] },
    { key: "invite", label: "Invite an overdue customer back", class: "message", channel: "sms", sends: true, risk: "medium", tool: "sms.send", data: ["personal"] },
  ],
  standing: { action: "find_overdue", label: "Find customers who are overdue" },
});

defineSkill({
  key: "inbox", version: "1.0.0", name: "Inbox",
  summary: "Sorts the shared inbox, drafts replies and flags what needs a person.",
  inputs: z.object({ threadRef: ref.optional() }).strict(),
  outputs: z.object({ sorted: z.number().int().min(0), drafted: z.number().int().min(0) }).strict(),
  requiredConnections: ["mailbox"], risk: "medium",
  actions: [
    { key: "sort", label: "Sort new email", class: "read", channel: "email", sends: false, risk: "low", tool: "mail.label", data: ["personal"] },
    { key: "reply", label: "Reply to an email", class: "message", channel: "email", sends: true, risk: "medium", tool: "mail.send", data: ["personal"] },
  ],
  standing: { action: "sort", label: "Sort the shared inbox" },
});

defineSkill({
  key: "reviews", version: "1.0.0", name: "Review requests",
  summary: "Asks happy customers for a review after a visit or job.",
  inputs: z.object({ visitRef: ref.optional() }).strict(),
  outputs: z.object({ requested: z.number().int().min(0) }).strict(),
  requiredConnections: ["texting", "reviews_profile"], risk: "low",
  actions: [
    { key: "find_recent", label: "Find recent visits", class: "read", channel: "system", sends: false, risk: "low", tool: "records.search", data: ["personal"] },
    { key: "request", label: "Ask for a review", class: "message", channel: "sms", sends: true, risk: "low", tool: "sms.send", data: ["personal"] },
  ],
  standing: { action: "find_recent", label: "Find visits to ask about" },
});

defineSkill({
  key: "follow_up", version: "1.0.0", name: "Follow-up",
  summary: "Follows up quotes, missed calls and unanswered enquiries; can propose payment plans or refunds for a person to decide.",
  inputs: z.object({ subjectRef: ref.optional(), amountCents: z.number().int().min(0).max(10_000_000).optional() }).strict(),
  outputs: z.object({ followedUp: z.number().int().min(0) }).strict(),
  requiredConnections: ["texting"], risk: "medium",
  actions: [
    { key: "missed_call_text", label: "Text back a missed caller", class: "message", channel: "sms", sends: true, risk: "low", tool: "sms.send", data: ["personal"] },
    { key: "nudge", label: "Follow up an open quote or enquiry", class: "message", channel: "email", sends: true, risk: "medium", tool: "mail.send", data: ["personal"] },
    { key: "propose_payment_plan", label: "Propose a payment plan or refund", class: "money", channel: null, sends: false, risk: "high", tool: "payments.propose", data: ["personal", "financial"] },
  ],
  standing: null,
});

defineSkill({
  key: "reporting", version: "1.0.0", name: "Reporting",
  summary: "Writes the daily summary and the weekly scorecard from the evidence log.",
  inputs: z.object({ period: z.enum(["day", "week", "month"]).default("day") }).strict(),
  outputs: z.object({ summary: note }).strict(),
  requiredConnections: [], risk: "low",
  actions: [
    { key: "daily_summary", label: "Write the daily summary", class: "report", channel: null, sends: false, risk: "low", tool: "report.write", data: ["internal"] },
  ],
  standing: { action: "daily_summary", label: "Write today's summary" },
});

/**
 * Which skills each result needs. Results are the plain labels a business picked (platform/identity/run-intake.ts);
 * matched on key words so Stage 4's published packs can reuse the same wording. Reporting is always included.
 */
const PLAYBOOK: readonly { words: RegExp; skills: readonly string[] }[] = [
  { words: /\b(chairs?|no-shows?|appointments?|cancell?ations?)\b/i, skills: ["scheduling", "recall", "reviews"] },
  { words: /\b(overdue|recall|bring back|win back)\b/i, skills: ["recall"] },
  { words: /\b(answer|calls?|messages?|enquir(y|ies)|questions?)\b/i, skills: ["receptionist", "follow_up"] },
  { words: /\b(follow up|quotes?|leads?|abandoned)\b/i, skills: ["follow_up"] },
  { words: /\b(inbox|calendar)\b/i, skills: ["inbox", "scheduling"] },
  { words: /\b(paid|invoices?|rent)\b/i, skills: ["follow_up"] },
  { words: /\b(book|jobs?|consultations?|vacant|units?)\b/i, skills: ["scheduling"] },
];

/** The skill keys a result needs, in a stable order, always ending with reporting. */
export function skillsForResult(result: string): string[] {
  const out = new Set<string>();
  for (const p of PLAYBOOK) if (p.words.test(result)) for (const s of p.skills) out.add(s);
  if (!out.size) out.add("receptionist");
  out.delete("reporting");
  return [...[...out].sort(), "reporting"];
}
