/**
 * Email sequences from the sales app: a rep (or the owner) puts their own lead, or the people on a list, into one of
 * the business's sequences, and pauses, resumes or removes them. Before anything starts the rep sees the sending limits
 * and the unsubscribe rule, and confirms them. Everything a sequence does afterwards comes back as internal events and
 * lands on the lead's timeline (the consumer at the bottom of this file).
 */
import "server-only";
import { z } from "zod";
import type { Actor } from "@/platform/identity";
import type { Queryable } from "@/shared/db/client";
import { publish } from "@/shared/events/outbox";
import { registerConsumer } from "@/shared/events/consume";
import type { DeliveredEvent } from "@/shared/events/contracts";
import { isOptedOut, recordOptOut } from "@/platform/privacy";
import { outreach, OutreachRefused, ProviderError, ProviderUnavailable, type Enrolment, type OutreachStatus, type SequenceReadiness } from "@/platform/integrations";
import { Id, log, ok, read, refuse, run, type Ctx, type Meta, type Result, writable } from "./common";
import { ownLead } from "./leads";
import { toE164 } from "./phone";
import * as R from "./repo";

/** Plain words for each sequence enrolment status. */
export const STATUS_LABEL: Record<Enrolment["status"], string> = {
  active: "Sending", paused: "Paused", removed: "Removed", finished: "Finished", replied: "Replied", bounced: "Bounced", unsubscribed: "Unsubscribed",
};
/** What a rep is shown, and confirms, before a sequence starts (Rulebook 3, email). */
export const SEND_RULES = [
  "Every email has a working unsubscribe link and your business’s postal address.",
  "Subject lines and the sender’s name are honest about who you are and why you’re writing.",
  "Anyone who unsubscribes or bounces is blocked from every future sequence, automatically.",
] as const;

const domainOf = (email: string) => email.slice(email.lastIndexOf("@") + 1).toLowerCase();
/** This business's do-not-contact list holds addresses and whole domains. */
async function suppressed(c: Ctx, email: string): Promise<boolean> {
  const blocked = await R.suppressedValues(c.q, c.tenantId);
  return blocked.has(email.toLowerCase()) || blocked.has(domainOf(email));
}

/** Turns the integrations module's refusals into words a rep can act on; anything else is a real error. */
export async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); }
  catch (e) {
    if (e instanceof OutreachRefused) return refuse(e.message);
    if (e instanceof ProviderUnavailable) return refuse("The email sequence service didn’t answer. Nothing changed. Try again in a minute.");
    if (e instanceof ProviderError) return refuse("The email sequence service turned that down. Check the sequence still exists, then try again.");
    throw e;
  }
}

/** What the email sequence panel on a lead shows. */
export type SequencePanel = {
  status: OutreachStatus;
  sequences: { id: string; name: string; active: boolean }[];
  enrolments: (Omit<Enrolment, "startedAt" | "lastEventAt"> & { label: string; startedAt: string; lastEventAt: string | null })[];
  /** Why this lead can't be put in a sequence, if it can't. */
  blocked: string | null;
  /** The sequence service didn't answer just now (the panel's error state). */
  unreachable: boolean;
  rules: readonly string[];
};

/** The lead page's sequence panel: what account serves the business, its sequences, this lead's enrolments, and blocks. */
export function sequencePanel(actor: Actor, leadId: string): Promise<Result<SequencePanel | null>> {
  return read(actor, async (c) => {
    const l = await ownLead(c, leadId);
    if (!l) return null;
    const status = await outreach.status(c.q);
    const enrolments = (await outreach.enrolmentsFor(c.q, l.id)).map((e) => ({ ...e, label: STATUS_LABEL[e.status], startedAt: e.startedAt.toISOString(), lastEventAt: e.lastEventAt?.toISOString() ?? null }));
    let blocked: string | null = null;
    if (!l.email) blocked = "Reveal this person’s email first.";
    else if (await isOptedOut(c.q, { email: l.email })) blocked = "This person asked not to be contacted.";
    else if (await suppressed(c, l.email)) blocked = "This address is on your do-not-contact list.";
    else if (await outreach.isBlocked(c.q, l.email)) blocked = "This address bounced or unsubscribed before, so it can’t be added to any sequence.";
    let sequences: SequencePanel["sequences"] = [];
    let unreachable = false;
    if (status.mode !== "none") {
      try { sequences = await outreach.sequences(c.q); }
      catch (e) { if (!(e instanceof ProviderUnavailable || e instanceof OutreachRefused || e instanceof ProviderError)) throw e; unreachable = true; }
    }
    return { status, sequences, enrolments, blocked, unreachable, rules: SEND_RULES };
  });
}

/** Sending limits and the unsubscribe check for one sequence, shown before the rep confirms. */
export function sequenceReadiness(actor: Actor, input: { leadId: string; sequenceId: string }): Promise<Result<SequenceReadiness>> {
  return run(actor, "sales.workspace", async (c) => {
    (await ownLead(c, input.leadId, { forWrite: true }))!;
    const id = z.string().trim().min(1, "Pick a sequence.").max(200).parse(input.sequenceId);
    return ok(await guarded(() => outreach.readiness(c.q, id)));
  });
}

/** For the lists page: the business's sequences and the sending rules, without a lead. */
export function sequenceOptions(actor: Actor): Promise<Result<Omit<SequencePanel, "enrolments" | "blocked">>> {
  return read(actor, async (c) => {
    const status = await outreach.status(c.q);
    let sequences: SequencePanel["sequences"] = [];
    let unreachable = false;
    if (status.mode !== "none") {
      try { sequences = await outreach.sequences(c.q); }
      catch (e) { if (!(e instanceof ProviderUnavailable || e instanceof OutreachRefused || e instanceof ProviderError)) throw e; unreachable = true; }
    }
    return { status, sequences, unreachable, rules: SEND_RULES };
  });
}

/** Sending limits and the unsubscribe check for one sequence, before a whole list goes in. */
export function listSequenceReadiness(actor: Actor, input: { listId: string; sequenceId: string }): Promise<Result<SequenceReadiness>> {
  return run(actor, "sales.workspace", async (c) => {
    const listId = Id("That list no longer exists.").parse(input.listId);
    if (!(await R.getList(c.q, c.tenantId, listId))) return refuse("That list no longer exists.");
    const id = z.string().trim().min(1, "Pick a sequence.").max(200).parse(input.sequenceId);
    return ok(await guarded(() => outreach.readiness(c.q, id)));
  });
}

const Start = z.object({
  leadId: z.string(),
  sequenceId: z.string().trim().min(1, "Pick a sequence.").max(200),
  confirmed: z.literal(true, { message: "Confirm the sending limits and the unsubscribe rule first." }),
});

async function startOne(c: Ctx, meta: Meta, leadId: string, sequenceId: string): Promise<Enrolment> {
  const l = (await ownLead(c, leadId, { forWrite: true }))!;
  if (!l.email) refuse("Reveal this person’s email first.");
  if (await isOptedOut(c.q, { email: l.email })) refuse("This person asked not to be contacted.");
  if (await suppressed(c, l.email!)) refuse("This address is on your do-not-contact list.");
  const [firstName, ...rest] = l.name.trim().split(/\s+/);
  const e = await guarded(() => outreach.enrol(c.q, { leadId: l.id, sequenceId, userId: c.userId,
    prospect: { email: l.email!, firstName: firstName ?? "", lastName: rest.join(" "), company: l.company, title: l.title || undefined } }));
  await R.addActivity(c.q, c.tenantId, { leadId: l.id, userId: c.userId, kind: "sequence", outcome: null, notes: `Added to the email sequence “${e.sequenceName}”` });
  await log(c, meta, { action: "sequence.started", targetType: "lead", targetId: l.id, label: `Put ${l.name} in the email sequence “${e.sequenceName}”`, after: e.sequenceName });
  return e;
}

/** Puts one lead in a sequence after the rep confirmed the sending limits and the unsubscribe rule. */
export function startSequence(actor: Actor, meta: Meta, input: z.input<typeof Start>): Promise<Result<undefined>> {
  return run(actor, "sales.workspace", async (c) => {
    await writable(c);
    const s = Start.parse(input);
    const e = await startOne(c, meta, s.leadId, s.sequenceId);
    return ok(undefined, `Added to “${e.sequenceName}”. The first email goes out on the sequence’s schedule.`);
  });
}

/** At most this many people per click: each one is a few calls to the sequence service. */
export const LIST_BATCH = 25;

/**
 * Puts the people on a list in a sequence: everyone with a revealed email who isn't blocked. People who aren't leads yet
 * become the rep's leads first. Reports who was added and why anyone was skipped.
 */
export function startSequenceForList(actor: Actor, meta: Meta, input: { listId: string; sequenceId: string; confirmed: true }):
  Promise<Result<{ added: number; skipped: number; remaining: number }>> {
  return run(actor, "sales.workspace", async (c) => {
    await writable(c);
    const listId = Id("That list no longer exists.").parse(input.listId);
    const s = Start.omit({ leadId: true }).parse({ sequenceId: input.sequenceId, confirmed: input.confirmed });
    const list = await R.getList(c.q, c.tenantId, listId);
    if (!list) return refuse("That list no longer exists.");
    const people = (await R.members(c.q, c.tenantId, listId)).filter((m) => m.contactId);
    let added = 0, skipped = 0, tried = 0;
    const current = new Set<string>();
    for (const m of people) {
      if (tried >= LIST_BATCH) break;
      if (!m.email) { skipped++; continue; }
      let leadId = m.leadId;
      if (leadId) {
        const l = await R.getLead(c.q, c.tenantId, leadId);
        if (!l || (!c.seesTeam && l.ownerId !== c.userId)) { skipped++; continue; }
        if ((await outreach.enrolmentsFor(c.q, leadId)).some((e) => e.sequenceId === s.sequenceId && (e.status === "active" || e.status === "paused"))) { current.add(leadId); continue; }
      }
      if (await isOptedOut(c.q, { email: m.email }) || await suppressed(c, m.email) || await outreach.isBlocked(c.q, m.email)) { skipped++; continue; }
      tried++;
      if (!leadId) {
        leadId = await R.createLead(c.q, c.tenantId, { contactId: m.contactId!, companyId: m.companyId, ownerId: c.userId, source: "search" });
        await publish(c.q, { type: "lead.created", payload: { leadId, source: "search" } });
      }
      await startOne(c, meta, leadId, s.sequenceId);
      added++;
    }
    const remaining = Math.max(0, people.filter((m) => m.email).length - added - skipped - current.size);
    if (!added && !remaining) return refuse(skipped ? "Nobody on this list can be added: they have no revealed email, opted out or are blocked." : "Everyone on this list is already in that sequence.");
    return ok({ added, skipped, remaining },
      `${added} added to the sequence${skipped ? `, ${skipped} skipped (no email, opted out or blocked)` : ""}${remaining ? `. ${remaining} more to go: run it again to add them.` : "."}`);
  });
}

const Change = z.object({ leadId: z.string(), sequenceId: z.string().trim().min(1).max(200), change: z.enum(["pause", "resume", "remove"]) });
const DONE = { pause: "Paused", resume: "Resumed", remove: "Removed from the sequence" } as const;
const NOTE = { pause: "Sequence paused", resume: "Sequence resumed", remove: "Removed from the sequence" } as const;

/** Pauses, resumes or removes the lead in a sequence. */
export function changeSequence(actor: Actor, meta: Meta, input: z.input<typeof Change>): Promise<Result<undefined>> {
  return run(actor, "sales.workspace", async (c) => {
    const s = Change.parse(input);
    const l = (await ownLead(c, s.leadId, { forWrite: true }))!;
    if (s.change === "resume" && l.email && await suppressed(c, l.email)) refuse("This address is on your do-not-contact list.");
    const e = await guarded(() => outreach.changeEnrolment(c.q, { leadId: l.id, sequenceId: s.sequenceId, change: s.change, email: l.email }));
    await R.addActivity(c.q, c.tenantId, { leadId: l.id, userId: c.userId, kind: "sequence", outcome: null, notes: `${NOTE[s.change]}: “${e.sequenceName}”` });
    await log(c, meta, { action: `sequence.${s.change === "remove" ? "removed" : s.change === "pause" ? "paused" : "resumed"}`, targetType: "lead", targetId: l.id,
      label: `${NOTE[s.change]} for ${l.name}: “${e.sequenceName}”` });
    return ok(undefined, `${DONE[s.change]}: “${e.sequenceName}”`);
  });
}

// ---------- What sequences do, onto the lead's timeline ----------

const fromMailbox = (p: Record<string, unknown>) => p.source === "mailbox";
/** Timeline text per event. null = nothing to add (a mailbox send is put on the timeline by sendLeadEmail itself). */
const TEXT: Partial<Record<DeliveredEvent["type"], (p: Record<string, unknown>) => string | null>> = {
  "email.sent": (p) => (fromMailbox(p) ? null : typeof p.step === "number" ? `Sequence email ${p.step} sent` : "Sequence email sent"),
  "email.opened": () => "Opened a sequence email",
  "email.clicked": () => "Clicked a link in a sequence email",
  "email.replied": (p) => (fromMailbox(p) ? "Replied to your email. Read it in your mailbox." : "Replied to a sequence email"),
  "email.bounced": () => "A sequence email bounced. Added to your do-not-contact list; they won’t be emailed again.",
  "prospect.unsubscribed": (p) => (fromMailbox(p) ? "Replied asking you to stop. Added to your do-not-contact list and the opt-out list."
    : "Unsubscribed from sequence emails. Added to your do-not-contact list and the opt-out list."),
  "sequence.outcome_changed": (p) => `Outcome set in the sequence: ${String(p.outcome ?? "").replace(/[\u0000-\u001f<>]/g, "").slice(0, 40)}`,
  "sequence.finished": () => "Finished the sequence",
};
/** Consumer name for applying sequence events to leads. */
export const CONSUMER = "sales.sequence-events";

/** Applies one sequence event to this business's lead. Runs in the business's transaction; a repeat changes nothing. */
export async function applySequenceEvent(q: Queryable, e: DeliveredEvent): Promise<void> {
  const tenantId = e.tenantId!;
  const p = e.payload as Record<string, unknown>;
  const leadId = typeof p.leadId === "string" ? p.leadId : null;
  const text = TEXT[e.type];
  if (!leadId || !text) return;
  const fresh = await q.query("insert into sales.event_receipts(tenant_id, event_id, consumer) values ($1,$2,$3) on conflict do nothing", [tenantId, e.id, CONSUMER]);
  if (!fresh.rowCount) return;
  const l = await R.getLead(q, tenantId, leadId);
  if (!l) return;
  const note = text(p);
  if (note) await R.addActivity(q, tenantId, { leadId: l.id, userId: null, kind: fromMailbox(p) ? "email" : "sequence", outcome: null, notes: note });
  if ((e.type === "email.sent" || e.type === "email.replied") && l.stage === "new") await R.updateLead(q, tenantId, l.id, { stage: "contacted" });
  if (e.type === "email.replied" && !l.nextStep) await R.updateLead(q, tenantId, l.id, { nextStep: "Answer their reply", nextAt: new Date() });
  if ((e.type === "email.bounced" || e.type === "prospect.unsubscribed") && l.email) {
    // The tenant's suppression list: blocked from every future sequence, including ones started here.
    await R.addSuppression(q, tenantId, l.email.toLowerCase(), e.type === "email.bounced" ? "Bounced" : "Unsubscribed", null);
    if (e.type === "prospect.unsubscribed") {
      await recordOptOut(q, { email: l.email, note: fromMailbox(p) ? "Asked to stop in a reply" : "Unsubscribed via an email sequence" });
      // "Stop calling me", written in an email, is about the phone as much as the email.
      const phone = p.channel === "call" ? toE164(l.phone) : null;
      if (phone) {
        await R.addSuppression(q, tenantId, phone, "Asked not to be called", null);
        await recordOptOut(q, { phone, note: "Asked not to be called, in a reply" });
      }
      if (l.stage !== "won") await R.updateLead(q, tenantId, l.id, { stage: "lost", lostReason: "Unsubscribed", nextStep: "", nextAt: null });
    }
  }
}

registerConsumer({ name: CONSUMER, types: Object.keys(TEXT) as DeliveredEvent["type"][], handle: applySequenceEvent });
