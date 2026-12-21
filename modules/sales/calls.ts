/**
 * Calls and texts from the sales app, the same whichever provider carries them. A rep calls or texts their own lead
 * (the owner, anyone's). Before anything is dialled or sent: the lead's number must be revealed, the person must not be
 * on the shared opt-out list or this business's do-not-contact list, and the integrations module checks the national
 * Do Not Call registry, calling hours in the lead's time zone, credits and carrier registration. Results land on the
 * lead's timeline through the consumer at the bottom.
 */
import "server-only";
import { z } from "zod";
import { can, type Actor } from "@/modules/identity/permissions";
import { hasService } from "@/modules/identity/services";
import type { Queryable } from "@/shared/db/client";
import { registerConsumer } from "@/shared/events/consume";
import type { DeliveredEvent } from "@/shared/events/contracts";
import { hashSubject, isOptedOut, recordOptOut } from "@/modules/privacy";
import { calling, phoneLine, ProviderError, ProviderUnavailable, TelephonyRefused, CONSENT_MESSAGE, OPT_OUT_LINE, type CallView, type StartedCall, type TextView, registerLeadFinder } from "@/modules/integrations";
import { Id, log, ok, read, refuse, run, type Ctx, type Meta, type Result, writable } from "./common";
import { ownLead } from "./leads";
import * as R from "./repo";
import { toE164 } from "./phone";

export { toE164 };

/** This business's do-not-contact list holds phone numbers too (E.164). */
async function phoneSuppressed(c: Ctx, phone: string): Promise<boolean> {
  return (await R.suppressedValues(c.q, c.tenantId)).has(phone.toLowerCase());
}

/** Turns the integrations module's refusals into words a rep can act on. */
async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); }
  catch (e) {
    if (e instanceof TelephonyRefused) return refuse(e.message);
    if (e instanceof ProviderUnavailable) return refuse("The phone service didn’t answer. Nothing was charged. Try again in a minute.");
    if (e instanceof ProviderError) return refuse("The phone service turned that down. Nothing was charged. Try again, or tell your owner if it keeps happening.");
    throw e;
  }
}

const OUTCOME_TEXT: Record<string, string> = { connected: "Connected", no_answer: "No answer", busy: "Busy", failed: "Didn’t connect" };
const minutes = (s: number | null) => (s ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : "0:00");

/** What the call panel on a lead shows: how calls are placed, whether calling is allowed now and the latest call. */
export type CallPanel = {
  /** browser: the platform's phone in the browser. own_line: the rep's own RingCentral rings first (click-to-call). */
  via: "browser" | "own_line";
  canCall: boolean; canText: boolean; blocked: string | null; textBlocked: string | null; phoneMasked: string | null;
  recordCalls: boolean; consentMessage: string; optOutLine: string;
  calls: (Omit<CallView, "startedAt"> & { startedAt: string; label: string; length: string })[];
  texts: (Omit<TextView, "at"> & { at: string })[];
};

/** The lead page's phone panel: whether the rep may call or text now (and why not), and past calls and texts. */
export function callPanel(actor: Actor, leadId: string): Promise<Result<CallPanel | null>> {
  return read(actor, async (c) => {
    const l = await ownLead(c, leadId);
    if (!l) return null;
    const phone = toE164(l.phone);
    // A rep who connected their own RingCentral (and whose owner turned it on) calls through it instead of the browser phone.
    const own = await phoneLine.mine(c.q);
    const ownLine = own.connected && own.available ? (own.status === "active" ? "ready" : "reconnect") : null;
    let blocked: string | null = null;
    if (!can(actor, "calls.make", { tenantId: actor.tenantId })) blocked = NO_CALLS;
    else if (!l.phone) blocked = "Reveal this person’s phone number first.";
    else if (!phone) blocked = "This phone number isn’t in a format that can be dialled.";
    else if (await isOptedOut(c.q, { phone })) blocked = "This person asked not to be contacted.";
    else if (await phoneSuppressed(c, phone)) blocked = "This number is on your do-not-contact list.";
    else {
      const b = await calling.callBlock(c.q, phone, { live: false });
      if (b) blocked = b.message;
      else if (ownLine === "reconnect") blocked = "Your RingCentral sign-in has ended. Sign in again in Your settings to call from here.";
      else if (!ownLine && !(await calling.activeNumber(c.q))) blocked = "Your business has no active phone number yet. Your owner can add one in Company settings.";
    }
    const status = await calling.textingStatus(c.q);
    const textBlocked = !hasService(actor.services, "sms") ? NO_SMS_FOR_YOU
      : !can(actor, "texting.send", { tenantId: actor.tenantId }) ? NO_SMS
      // Texts count as calls (TCPA; FCC 23-107 puts them under the Do Not Call registry), so every call block, calling
      // hours included, blocks a text too (docs/industry/sales/RULES.md).
      : blocked ? blocked
      : status.registration !== "approved" ? "Texting starts once your business’s carrier registration is approved."
      : !status.numberReady ? "None of your business’s numbers is registered for texting yet." : null;
    const settings = await calling.settings(c.q);
    const calls = (await calling.callsForLead(c.q, l.id)).map((x) => ({ ...x, startedAt: x.startedAt.toISOString(), length: minutes(x.durationSec),
      label: x.outcome ? OUTCOME_TEXT[x.outcome] ?? "Ended" : x.status === "answered" ? "Talking" : "Calling…" }));
    const texts = (await calling.textsForLead(c.q, l.id)).map((t) => ({ ...t, at: t.at.toISOString() }));
    const recordCalls = ownLine ? !!(await phoneLine.announcementStatus(c.q)).confirmedAt : settings.recordCalls;
    return { via: ownLine ? "own_line" : "browser", canCall: !blocked, canText: !textBlocked, blocked, textBlocked, phoneMasked: l.phone ? `••• ${l.phone.replace(/\D/g, "").slice(-4)}` : null,
      recordCalls, consentMessage: CONSENT_MESSAGE, optOutLine: OPT_OUT_LINE, calls, texts };
  });
}

/** Click-to-call. Returns the browser phone's login (live) or plays a demo call through (no provider switched on). */
export function startCall(actor: Actor, meta: Meta, input: { leadId: string }): Promise<Result<StartedCall>> {
  return run(actor, "sales.workspace", async (c) => {
    // The owner can switch calls off for one person (the Calls service); the dialer says so instead of a bare 403.
    if (!can(actor, "calls.make", { tenantId: actor.tenantId })) refuse(NO_CALLS);
    await writable(c);
    const l = (await ownLead(c, input.leadId, { forWrite: true }))!;
    const phone = toE164(l.phone);
    if (!phone) return refuse("Reveal this person’s phone number first.");
    if (await phoneSuppressed(c, phone)) refuse("This number is on your do-not-contact list.");
    const r = await guarded(() => calling.startBrowserCall(c.q, { leadId: l.id, userId: c.userId, to: phone }));
    await log(c, meta, { action: "call.started", targetType: "lead", targetId: l.id, label: `Called ${l.name}` });
    return ok(r, r.demo ? "Demo call connected (nothing was dialled)" : "Calling… answer in your browser");
  });
}

/** Ends the rep's call in progress (sales.workspace). */
export function hangUp(actor: Actor, meta: Meta, input: { callId: string }): Promise<Result<undefined>> {
  return run(actor, "sales.workspace", async (c) => {
    const id = Id("That call no longer exists.").parse(input.callId);
    await guarded(() => calling.hangUp(c.q, { callId: id, userId: c.userId }));
    return ok(undefined, "Call ended");
  });
}

/** For the call dock to follow a live call. Only the rep who placed it, or the owner. */
export function callStatus(actor: Actor, callId: string): Promise<Result<(Omit<CallView, "startedAt"> & { startedAt: string }) | null>> {
  return read(actor, async (c) => {
    const id = Id("That call no longer exists.").safeParse(callId);
    if (!id.success) return null;
    const v = await calling.callById(c.q, id.data);
    if (!v || (!c.seesTeam && v.userId !== c.userId)) return null;
    return { ...v, startedAt: v.startedAt.toISOString() };
  });
}

/** The call's recording (decrypted for this request only), for the rep who placed it or the owner. Audited. */
export function callRecording(actor: Actor, meta: Meta, callId: string): Promise<Result<{ bytes: Buffer; contentType: string } | null>> {
  return run(actor, "sales.workspace", async (c) => {
    const id = Id("That call no longer exists.").safeParse(callId);
    const v = id.success ? await calling.callById(c.q, id.data) : null;
    if (!v || (!c.seesTeam && v.userId !== c.userId)) return ok(null);
    const r = await calling.recordingFor(c.q, v.id);
    if (r) await log(c, meta, { action: "call.recording_played", targetType: "call", targetId: v.id, label: "Played a call recording" });
    return ok(r);
  });
}
/** The call's transcript, for the rep who placed it or the owner. Audited. */
export function callTranscript(actor: Actor, meta: Meta, input: { callId: string }): Promise<Result<{ text: string }>> {
  return run(actor, "sales.workspace", async (c) => {
    const id = Id("That call no longer exists.").parse(input.callId);
    const v = await calling.callById(c.q, id);
    if (!v || (!c.isOwner && v.userId !== c.userId)) return refuse("That call isn’t yours.");
    const t = await calling.transcriptFor(c.q, v.id);
    if (!t) return refuse("There’s no transcript for this call yet.");
    await log(c, meta, { action: "call.transcript_read", targetType: "call", targetId: v.id, label: "Read a call transcript" });
    return ok({ text: t.text });
  });
}

/** The owner switched calls off for this person (the Calls service). */
const NO_CALLS = "Calls aren’t turned on for you. Ask your owner if you need them.";
/** What a rep sees when the business doesn't have the SMS add-on. */
const NO_SMS = "Texting isn’t switched on for your business. Your owner can ask for SMS in Billing.";
/** The business has texting but the owner hasn't given it to this person (the Texting service). */
const NO_SMS_FOR_YOU = "Texting isn’t turned on for you. Ask your owner if you need it.";

const Text = z.object({ leadId: z.string(), body: z.string().trim().min(1, "Write a message first.").max(900, "Keep texts under 900 characters.") });

/** Sends a text to the lead. The opt-out line is added to every message. Logged on the timeline and audited. */
export function sendText(actor: Actor, meta: Meta, input: z.input<typeof Text>): Promise<Result<{ segments: number }>> {
  return run(actor, "sales.workspace", async (c) => {
    await writable(c);
    // Texting is the SMS add-on: refused on the server when the business doesn't have it, or the owner didn't give it
    // to this person (the Texting service).
    if (!hasService(actor.services, "sms")) refuse(NO_SMS_FOR_YOU);
    if (!can(actor, "texting.send", { tenantId: actor.tenantId })) refuse(NO_SMS);
    const p = Text.parse(input);
    const l = (await ownLead(c, p.leadId, { forWrite: true }))!;
    const phone = toE164(l.phone);
    if (!phone) return refuse("Reveal this person’s phone number first.");
    if (await phoneSuppressed(c, phone)) refuse("This number is on your do-not-contact list.");
    const r = await guarded(() => calling.sendBusinessText(c.q, { leadId: l.id, userId: c.userId, to: phone, body: p.body }));
    await R.addActivity(c.q, c.tenantId, { leadId: l.id, userId: c.userId, kind: "text", outcome: null, notes: `Text sent: ${p.body}`.slice(0, 2000) });
    if (l.stage === "new") await R.updateLead(c.q, c.tenantId, l.id, { stage: "contacted" });
    await log(c, meta, { action: "text.sent", targetType: "lead", targetId: l.id, label: `Texted ${l.name}`, after: `${r.segments} part${r.segments === 1 ? "" : "s"}` });
    return ok({ segments: r.segments }, "Text sent");
  });
}

// ---------- Calls and texts onto the lead's timeline ----------

/** Consumer name for applying call and text events to leads. */
export const CALL_CONSUMER = "sales.call-events";

/** Applies one call or text event to this business's lead. Runs in the business's transaction; a repeat changes nothing. */
export async function applyCallEvent(q: Queryable, e: DeliveredEvent): Promise<void> {
  const tenantId = e.tenantId!;
  const fresh = await q.query("insert into sales.event_receipts(tenant_id, event_id, consumer) values ($1,$2,$3) on conflict do nothing", [tenantId, e.id, CALL_CONSUMER]);
  if (!fresh.rowCount) return;
  if (e.type === "call.completed") {
    const p = e.payload as DeliveredEvent<"call.completed">["payload"];
    const l = p.leadId ? await R.getLead(q, tenantId, p.leadId) : null;
    if (!l) return;
    const text = OUTCOME_TEXT[p.outcome] ?? "Ended";
    await R.addActivity(q, tenantId, { leadId: l.id, userId: null, kind: "call", outcome: null, notes: p.outcome === "connected" ? `Call, ${minutes(p.durationSec)} · ${text}` : `Call · ${text}` });
    if (p.outcome === "connected" && l.stage === "new") await R.updateLead(q, tenantId, l.id, { stage: "contacted" });
    return;
  }
  if (e.type === "text.received") {
    const p = e.payload as DeliveredEvent<"text.received">["payload"];
    // Find the lead by the sender's fingerprint among this business's revealed numbers.
    const leadId = (await R.leadPhones(q, tenantId)).find((x) => { const n = toE164(x.phone); return n && hashSubject("phone", n) === p.peerHash; })?.leadId ?? null;
    if (!leadId) return;
    await calling.linkTextToLead(q, p.textId, leadId);
    const l = (await R.getLead(q, tenantId, leadId))!;
    const phone = toE164(l.phone);
    if (p.keyword === "stop") {
      if (phone) await R.addSuppression(q, tenantId, phone, "Replied STOP to a text", null);
      // The number as stored, not toE164's +1 guess: a guessed country code would narrow the opt-out to the wrong
      // country (migration 0084). The texting module has already recorded the sender's own number as the provider gave it.
      if (l.phone) await recordOptOut(q, { phone: l.phone, note: "Replied STOP to a text" });
      await R.addActivity(q, tenantId, { leadId, userId: null, kind: "text", outcome: null, notes: "Replied STOP. Added to your do-not-contact list and the opt-out list; they won’t be texted or called again." });
      if (l.stage !== "won") await R.updateLead(q, tenantId, leadId, { stage: "lost", lostReason: "Opted out by text", nextStep: "", nextAt: null });
      return;
    }
    await R.addActivity(q, tenantId, { leadId, userId: null, kind: "text", outcome: null, notes: p.keyword === "help" ? "Asked for help by text" : "Replied by text" });
    if (!l.nextStep) await R.updateLead(q, tenantId, leadId, { nextStep: "Answer their text", nextAt: new Date() });
  }
}

registerConsumer({ name: CALL_CONSUMER, types: ["call.completed", "text.received"], handle: applyCallEvent });

/**
 * Which lead a call was with, by phone number, for a business's own phone system (RingCentral reports calls the rep
 * dialled from their own phone too). Runs in the caller's business transaction; returns ids only.
 */
export async function findLeadByPhone(q: Queryable, phoneE164: string, repUserId: string | null): Promise<{ leadId: string; ownerId: string } | null> {
  const t = (await q.query<{ t: string | null }>("select app.current_tenant() t")).rows[0]?.t;
  if (!t) return null;
  const l = await R.leadByPhone(q, t, phoneE164, repUserId);
  return l ? { leadId: l.id, ownerId: l.ownerId } : null;
}

// The business's own phone system (integrations) finds call leads through this; integrations never imports sales.
registerLeadFinder(findLeadByPhone);
