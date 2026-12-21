/**
 * The integrations module's public face. Feature code imports from here only; it never touches an adapter, the
 * registry, tokens or the job runtime. Every function takes the caller's business transaction, routes by the
 * business's settings, and returns our own data: never a provider name, key or token.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";
import { isOptedOut, isOptedOutHashed } from "@/modules/privacy";
import { invoke } from "./call";
import { findStored, storeRecord } from "./store";
import { termsFor } from "./terms";
import { getAdapter } from "./catalog";
import { recordLookup } from "./ledger";
import type { CalendarEventInput, OutreachActivity, ProspectInput, Signal } from "./ports";
import type { Company } from "./models";
import { hitOf, normaliseCompanies } from "./models";
import { linkExternal } from "./webhooks";
import * as Prospects from "./prospects";
import * as Discussions from "./discussions";
import * as O from "./outreach";
import * as T from "./telephony";
import * as N from "./numbers";
import * as X from "./texting";
import * as D from "./dnc";
import type { CompanyHit } from "./contract";

export { eraseSubjects } from "./store";
export { receiveWebhook, MAX_BODY as MAX_WEBHOOK_BODY, linkExternal, setupWebhook, setWebhookSecret, hasWebhookSecret, type WebhookResult } from "./webhooks";
export { ProviderUnavailable } from "./contract";
export { ProviderError } from "./errors";
export { TelephonyRefused, DEFAULT_PRICES, type PhoneNumber, type NumberChoice, type TelephonySettings } from "./numbers";
export { CONSENT_MESSAGE, type CallView, type CallBlock, type StartedCall } from "./telephony";
export { OPT_OUT_LINE, keywordOf, REGISTRATION_COST_USD, USE_CASES, VERTICALS, RegistrationInput, segmentsOf, withOptOutLine, type TextView, type TextingStatus, type Registration, type RegistrationRow } from "./texting";
export { REFRESH_DAYS as DNC_REFRESH_DAYS, type DncStatus } from "./dnc";
export { usageForTenant } from "./ledger";
export { assistantServiceToken } from "./assistant-secrets";
export { lookupRegistry, checkExclusions, SOURCE_LABELS as CREDENTIAL_SOURCES, type RegistryCheck, type ExclusionCheck, type ListCheck, type CheckSource } from "./credentials";
/**
 * Credential check types (registries and exclusion lists) for the Hiring pack, re-exported so callers import this
 * facade only.
 */
export type { PersonQuery, RegistryRecord, ExclusionMatch } from "./ports/credentials";
export { researchModelCredentials, getResearchModelSettings, saveResearchModelSettings, ResearchModelSettings, RESEARCH_MODEL_DEFAULTS, RESEARCH_MODEL_KEY, type ResearchModelCredentials } from "./research-model";
export { runModelCall, modelFailure, MODEL_LIMITS, MODEL_LIMITS_BY_PROVIDER, type ModelProvider, type ModelCall } from "./llm";
export { sendPlatformMail, mailDelivery, MailUnavailable, TEMPLATE_LABEL as MAIL_TEMPLATE_LABEL, type MailDelivery } from "./mail";
export { OutreachRefused, STEP_LIMITS, MERGE_FIELDS, type StepEditing, type OutreachStatus, type OutreachMode, type Enrolment, type EnrolmentStatus, type SequencerConnection, type ConnectResult } from "./outreach";
/** Sequence step types, re-exported for the sales module's sequence screens. */
export type { SequenceReadiness, SequenceStep, SequenceStepChannel } from "./ports";

/** The person asked not to be contacted (the shared opt-out list). Nothing was sent to any provider. */
export class OptedOut extends Error {
  constructor() { super("This person has asked not to be contacted."); this.name = "OptedOut"; }
}

/** Company details with their dates, never their source's name. */
export type DatedCompany = CompanyHit & { retrievedAt: string; lastVerifiedAt: string | null };
const dated = (c: Company): DatedCompany => ({ ...hitOf(c), retrievedAt: c.retrievedAt, lastVerifiedAt: c.lastVerifiedAt });

/** The provider and id that hold one of our records, from the links written when it was pushed. */
async function refFor(q: Queryable, entity: "lead" | "call", ourId: string | null, externalId?: string) {
  const r = (await q.query<{ provider_key: string; external_id: string; subject_hashes: string[] }>(`select provider_key, external_id, subject_hashes from integrations.external_refs
    where entity = $1 and ($2::uuid is null or our_id = $2) and ($3::text is null or external_id = $3) and external_id not like 'eh:%' order by created_at desc limit 1`, [entity, ourId, externalId ?? null])).rows[0];
  if (!r) throw new Error(entity === "lead" ? "That lead hasn't been added to a sequence yet" : "Unknown call");
  return r;
}

/**
 * The data contract: companies, people, contact reveals, phone status and signals. Every lookup goes cache first,
 * then the providers in the routing order, then demo data, and is written to the lookup ledger; callers never learn
 * which provider answered.
 */
export const data = {
  findCompanies: Prospects.findCompanies,
  findContacts: Prospects.findContacts,
  enrichContact: Prospects.enrichContact,
  revealPhone: Prospects.revealPhone,
  phoneStatus: Prospects.phoneStatus,

  /**
   * Full company details, with when they were retrieved and last verified. Our store first (within the source's terms);
   * a provider when it's missing or old; the stored copy of any age, with its real dates, if providers are down.
   */
  async enrichCompany(q: Queryable, companyRef: string): Promise<DatedCompany | null> {
    const stored = (await findStored(q, "company", companyRef, null)) as Company | null;
    // A record saved from a search may lack the details a company lookup adds (head count, city): only a full one is reused.
    const full = !!stored && (stored.staff > 0 || !!stored.city);
    if (stored && full && +new Date(stored.retrievedAt) > Date.now() - termsFor(stored.source).companyReuseDays * 86400000) return dated(stored);
    // Details the first provider left out (head count, city, founded year) are filled by another provider on the route
    // that offers it, found by the company's website or name. The record keeps its own source and dates.
    const withExtras = async (c: Company): Promise<Company> => {
      if (!Prospects.thinCompany(c)) return c;
      const merged = { ...c, ...(await Prospects.fillCompany(q, hitOf(c), { name: c.name, domain: c.website ?? stored?.website ?? null })) };
      if (merged.staff !== c.staff || merged.city !== c.city || merged.founded !== c.founded || merged.website !== c.website) await storeRecord(q, "company", merged);
      return merged;
    };
    const r = await invoke(q, "data", "enrichCompany", [companyRef], {
      payload: { companyRef }, bill: (x, cents) => ({ credits: 0, costCents: x.units * cents }),
      fallback: async () => (stored ? { value: dated(stored), units: 0 } : null),
    });
    const cost = r.value.units * (getAdapter(r.providerKey)?.creditCents ?? 0);
    if (r.servedFrom === "provider" && cost > 0) await recordLookup(q, { operation: "enrichCompany", subjectRef: companyRef, providerKey: r.providerKey, servedFrom: "provider", costCents: cost, creditsCharged: 0 });
    if (r.servedFrom === "provider" && r.value.value) {
      const c = normaliseCompanies([r.value.value], r.providerKey.toLowerCase())[0];
      if (c) { await storeRecord(q, "company", c); return dated(await withExtras(c)); }
      return null;
    }
    const v = r.value.value;
    if (!v) return null;
    if (r.servedFrom === "store") return stored ? dated(await withExtras(stored)) : (v as DatedCompany);
    const now = new Date().toISOString();
    return { ...v, retrievedAt: now, lastVerifiedAt: now };
  },

  /** News, social posts or search trends for a later research workspace. Never names the source; costs the business nothing. */
  research: Prospects.research,

  /** Public posts and comments about a subject from every platform allowed for this business. Never names the platform. */
  discussions: Discussions.searchDiscussions,
  /** Whether any discussion platform is switched on for this business. */
  discussionsOn: Discussions.discussionsOn,

  /** A company's buying signals. Every provider call that costs us credits goes in the lookup ledger (no business credits). */
  async getSignals(q: Queryable, companyRef: string): Promise<Signal[]> {
    const r = await invoke(q, "data", "getSignals", [companyRef], { payload: { companyRef }, bill: (x, cents) => ({ credits: 0, costCents: x.units * cents }),
      fallback: async () => ({ value: [], units: 0 }) });
    const cost = r.value.units * (getAdapter(r.providerKey)?.creditCents ?? 0);
    if (r.servedFrom === "provider" && cost > 0) await recordLookup(q, { operation: "signals", subjectRef: companyRef, providerKey: r.providerKey, servedFrom: "provider", costCents: cost, creditsCharged: 0 });
    return r.value.value;
  },
};

/**
 * The outreach contract: email sequences in the business's own sequencer account. Every entry point checks the
 * shared opt-out list before anything reaches the provider.
 */
export const outreach = {
  /** Adds the person to the business's email sequencer and links them to the lead. Refuses anyone on the opt-out list. */
  async upsertProspect(q: Queryable, p: { leadId: string; prospect: ProspectInput }): Promise<void> {
    if (await isOptedOut(q, { email: p.prospect.email })) throw new OptedOut();
    const r = await invoke(q, "outreach", "upsertProspect", [p.prospect], { payload: { leadId: p.leadId } });
    await linkExternal(q, { providerKey: r.providerKey, externalId: r.value.externalId, entity: "lead", ourId: p.leadId, subject: { email: p.prospect.email } });
  },
  /** Starts the emails. Checks the opt-out list again: the person may have opted out since they were pushed. */
  async addToSequence(q: Queryable, p: { leadId: string; sequenceId: string }): Promise<void> {
    const ref = await refFor(q, "lead", p.leadId);
    if (await isOptedOutHashed(q, ref.subject_hashes)) throw new OptedOut();
    await invoke(q, "outreach", "addToSequence", [ref.external_id, p.sequenceId], { only: ref.provider_key, payload: { leadId: p.leadId } });
  },
  async pauseProspect(q: Queryable, p: { leadId: string; sequenceId?: string }): Promise<void> {
    const ref = await refFor(q, "lead", p.leadId);
    await invoke(q, "outreach", "pauseProspect", [ref.external_id, p.sequenceId ?? ""], { only: ref.provider_key, payload: { leadId: p.leadId } });
  },
  status: O.outreachStatus,
  sequences: O.listSequences,
  readiness: O.readiness,
  isBlocked: O.isBlocked,
  enrolmentsFor: O.enrolmentsFor,
  enrol: O.enrol,
  changeEnrolment: O.changeEnrolment,
  stepEditing: O.stepEditing, sequenceSteps: O.sequenceSteps, saveSequenceSteps: O.saveSequenceSteps, createSequence: O.createSequence,
  setDemoSequenceActive: O.setDemoSequenceActive, allEnrolments: O.allEnrolments, checkSteps: O.checkSteps,
  sequencerConnections: O.sequencerConnections,
  connectSequencer: O.connectSequencer,
  disconnectSequencer: O.disconnectSequencer,
  lendPlatformAccount: O.lendPlatformAccount, sequencersForBusiness: O.sequencersForBusiness,
  withdrawPlatformAccount: O.withdrawPlatformAccount,
  async getActivity(q: Queryable, p: { leadId: string; since: string }): Promise<OutreachActivity[]> {
    const ref = await refFor(q, "lead", p.leadId);
    return (await invoke(q, "outreach", "getActivity", [ref.external_id, p.since], { only: ref.provider_key, payload: { leadId: p.leadId } })).value;
  },
};

/** Our call id → the provider and id that carried it. */
async function callRef(q: Queryable, callId: string) {
  const r = (await q.query<{ provider_key: string; external_id: string | null }>("select provider_key, external_id from integrations.calls where id = $1", [callId])).rows[0];
  if (!r?.external_id) throw new Error("Unknown call");
  return { provider_key: r.provider_key, external_id: r.external_id };
}
const currentUser = async (q: Queryable) => (await q.query<{ u: string | null }>("select app.current_user_id() u")).rows[0]?.u ?? null;

/**
 * The calling contract: calls, texts, numbers, recordings, carrier registration and the Do Not Call list. Opt-out is
 * checked before any call or text leaves the platform.
 */
export const calling = {
  /** The generic contract (a provider that places the call itself). Refuses numbers on the opt-out list. Returns our call id. */
  async startCall(q: Queryable, p: { leadId: string; to: string; from: string; record: boolean }): Promise<{ callId: string }> {
    if (await isOptedOut(q, { phone: p.to })) throw new OptedOut();
    const r = await invoke(q, "calling", "startCall", [{ to: p.to, from: p.from, record: p.record }], { payload: { leadId: p.leadId } });
    const callId = await T.recordExternalCall(q, { providerKey: r.providerKey, externalId: r.value.callId, direction: "outbound", leadId: p.leadId, userId: await currentUser(q), startedAt: new Date(), peer: p.to });
    return { callId };
  },
  async endCall(q: Queryable, p: { callId: string }): Promise<void> {
    const ref = await callRef(q, p.callId);
    await invoke(q, "calling", "endCall", [ref.external_id], { only: ref.provider_key });
  },
  async getRecording(q: Queryable, p: { callId: string }) {
    const ref = await callRef(q, p.callId);
    return (await invoke(q, "calling", "getRecording", [ref.external_id], { only: ref.provider_key })).value;
  },
  async getTranscript(q: Queryable, p: { callId: string }) {
    const ref = await callRef(q, p.callId);
    return (await invoke(q, "calling", "getTranscript", [ref.external_id], { only: ref.provider_key })).value;
  },
  async sendText(q: Queryable, p: { to: string; from: string; body: string }): Promise<{ messageId: string }> {
    if (await isOptedOut(q, { phone: p.to })) throw new OptedOut();
    return (await invoke(q, "calling", "sendText", [{ to: p.to, from: p.from, body: p.body.slice(0, 1600) }])).value;
  },

  // Click-to-call on the platform's voice account, and what every calling provider shares (telephony.ts).
  callBlock: T.callBlock,
  startBrowserCall: T.startBrowserCall,
  hangUp: T.hangUpCall,
  callsForLead: T.callsForLead,
  recentCalls: T.recentCalls,
  callById: T.callById,
  transcriptFor: T.transcriptFor,
  recordingFor: T.recordingFor,
  /** Shared contract for a business's own phone system (RingCentral). */
  recordExternalCall: T.recordExternalCall,
  recordCallEvent: T.recordCallEvent,
  saveRecording: T.saveRecording,
  saveTranscript: T.saveTranscript,
  // Numbers, browser phones and settings (numbers.ts).
  numbers: N.listNumbers,
  activeNumber: N.activeNumber,
  searchNumbers: N.searchNumbers,
  buyNumber: N.buyNumber,
  releaseNumber: N.releaseNumber,
  settings: N.telephonySettings,
  setRecordCalls: N.setRecordCalls,
  numberPrice: (q: Queryable) => N.priceOf(q, "number"),
  // Texting (texting.ts).
  sendBusinessText: X.sendBusinessText,
  textsForLead: X.textsForLead,
  textingStatus: X.textingStatus,
  linkTextToLead: X.linkTextToLead,
  registration: X.registrationFor,
  saveRegistration: X.saveRegistration,
  listRegistrations: X.listRegistrations,
  submitRegistration: X.submitRegistration,
  // The national Do Not Call registry (dnc.ts).
  dncStatus: D.dncStatus,
  importDnc: D.importDnc,
};

/** The calendar contract: free times, and events created, moved or cancelled on the person's own connected calendar. */
export const calendar = {
  async listAvailability(q: Queryable, p: { from: string; to: string; durationMin: number }) {
    return (await invoke(q, "calendar", "listAvailability", [p])).value;
  },
  async createEvent(q: Queryable, e: CalendarEventInput): Promise<{ eventId: string }> {
    return (await invoke(q, "calendar", "createEvent", [e])).value;
  },
  async updateEvent(q: Queryable, eventId: string, e: Partial<CalendarEventInput>): Promise<void> {
    await invoke(q, "calendar", "updateEvent", [eventId, e]);
  },
};

export { saveConnection, listConnections, disconnect, type ConnectionSummary } from "./connections";

// ---------- Accounts each person connects for themselves (their own phone system or calendar) ----------
export { listUserConnections, myConnection, disconnectUserConnection, teamConnectionStatus, keepConnectionsAlive, type UserConnectionSummary } from "./user-connections";

/**
 * Provider-side setup that has to wait until a person's connection is saved (e.g. a webhook subscription the provider
 * validates straight away). Each provider that needs one registers it here. "pending" = it will be retried later.
 */
const AFTER_CONNECT: Record<string, (actor: import("@/modules/identity/permissions").Actor) => Promise<"ok" | "pending">> = {};
/**
 * Lets a module run its own step right after a person connects an account (for example: keep one mailbox per
 * person), without this module importing that module.
 */
export function registerAfterConnect(providerKey: string, fn: (actor: import("@/modules/identity/permissions").Actor) => Promise<"ok" | "pending">) { AFTER_CONNECT[providerKey] = fn; }
/**
 * Runs the step registered for this provider after a person connects it. 'pending' means the screen should say the
 * connection is still finishing.
 */
export async function afterUserConnect(actor: import("@/modules/identity/permissions").Actor, providerKey: string): Promise<"ok" | "pending"> {
  const fn = AFTER_CONNECT[providerKey];
  return fn ? fn(actor) : "ok";
}
export { startConnect, finishConnect, safeReturnTo, OAUTH_COOKIE, STATE_TTL_MS, type ConnectError } from "./oauth";
export {
  CONSOLE_OAUTH_COOKIE, SIGN_IN_TTL_MS, startPlatformSignIn, finishPlatformSignIn, signOutPlatform, checkPlatformSignIn, renewPlatformSignIns,
  platformSignIns, signInSpec, signInRedirectUri, type SignInError, type SignInSummary,
} from "./platform-oauth";
export { signInClient } from "./adapters/platform-sign-in";

// ---------- Each person's own calendar (booking from a lead, two-way sync) ----------
import * as MyCal from "./calendar";
import { disconnectUserConnection as disconnectMine, listUserConnections as listMine } from "./user-connections";
import { withTenant } from "@/shared/db/tenant";
/** Free times, booking with a video link, moving, cancelling and reading back meetings on the signed-in person's calendar. */
export const myCalendar = {
  status: MyCal.status, freeTimes: MyCal.freeTimes, isFree: MyCal.isFree, book: MyCal.book, unbook: MyCal.unbook, move: MyCal.move, cancel: MyCal.cancel,
  readEvents: MyCal.readEvents, ensureWatch: MyCal.ensureWatch, markSynced: MyCal.markSynced, dueForSync: MyCal.dueForSync,
};
export { CalendarNotConnected, receiveNotification as receiveCalendarNotification, type MyCalendar, type CalendarChoice, type Notified } from "./calendar";
export { isTimeZone } from "./slots";

/**
 * After someone connects a calendar: one calendar per person (connecting one disconnects the other, so meetings never
 * split across two), then ask the new one to send change notifications.
 */
for (const key of ["GoogleCalendar", "Microsoft365"]) {
  registerAfterConnect(key, async (actor) => withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as "sales" }, async (q) => {
    for (const other of await listMine(q))
      if (other.providerKey !== key && other.status !== "disconnected" && ["GoogleCalendar", "Microsoft365"].includes(other.providerKey)) {
        await MyCal.stopWatch(q, other.providerKey);
        await disconnectMine(q, actor, other.providerKey);
      }
    try { return (await MyCal.ensureWatch(q)) ? "ok" : "pending"; } catch { return "pending"; }
  }));
}

// ---------- Each person's own mailbox (send from their own address, read replies) ----------
import * as MB from "./mailbox";
/** The signed-in person's mailbox: connect card, app-password connect, send, disconnect; the owner's team view; the reply job. */
export const myMailbox = {
  status: MB.myMailbox, connectWithPassword: MB.connectWithPassword, disconnect: MB.disconnectMailbox, send: MB.sendEmail, sentToday: MB.sentToday, lastThreadFor: MB.lastThreadFor,
  team: MB.teamMailboxes, syncReplies: MB.syncMailboxReplies, hardDailyCap: MB.HARD_DAILY_CAP, messages: MB.mailboxMessages,
};
// ---------- The business's company email account (Google Workspace / Microsoft 365, connected once by the owner) ----------
import * as CM from "./company-mail";
/** The owner's company email account: status, connect (start/finish), check, disconnect. No token ever leaves the module. */
export const companyMailbox = {
  status: CM.companyMail, start: CM.startCompanyConnect, finish: CM.finishCompanyConnect, check: CM.checkCompanyMail, disconnect: CM.disconnectCompanyMail,
  cookie: CM.COMPANY_OAUTH_COOKIE, ttlMs: CM.COMPANY_STATE_TTL_MS,
};
/** Company and personal mailbox types and errors, re-exported so screens import this facade only. */
export type { CompanyMail, CompanyConnectError, CompanyFinish, CompanyMailChoice } from "./company-mail";
export { MailboxRefused, type MailMessage, type MyMailbox, type MailboxChoice, type PresetChoice, type TeamMailbox, type PasswordConnectResult, type CompanyNote } from "./mailbox";
/** After someone signs in to Gmail or Outlook: one mailbox per person, so any other mailbox they had is disconnected. */
for (const key of ["Gmail", "Outlook"]) {
  registerAfterConnect(key, async (actor) => withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as "sales" }, async (q) => {
    await MB.onlyOneMailbox(q, actor, key);
    return "ok" as const;
  }));
}

// ---------- RingCentral (each rep's own) ----------
import { asActor } from "@/shared/security/guard";
import { registerUserWebhookHandler } from "./user-webhooks";
import * as RC from "./ringcentral";
import { RC_KEY } from "./adapters/ringcentral";
registerAfterConnect(RC_KEY, (actor) => RC.afterConnect(actor, (fn) => asActor(actor, fn)));
registerUserWebhookHandler(RC_KEY, (t, raw) => RC.receiveRcEvent(t, raw));
// RingCentral recordings stay in RingCentral; the shared call record plays them back through the rep's own sign-in.
T.registerProviderRecording(RC_KEY, RC.fetchRcRecording);
/** The rep's own phone line (connect card, click-to-call) and the owner's recording-announcement confirmation. */
export const phoneLine = {
  providerKey: RC_KEY,
  mine: RC.myLine,
  setRingFrom: RC.setRingFrom,
  disconnect: RC.disconnectLine,
  placeCall: RC.placeCall,
  announcementStatus: RC.announcementStatus,
  setAnnouncementConfirmed: RC.setAnnouncementConfirmed,
  setBusinessUses: RC.setBusinessUsesRingCentral,
  fetchRecording: RC.fetchRcRecording,
};
export { OptedOutError as CallOptedOut, CallBlockedError as CallBlocked } from "./ringcentral";
export { setCallLedger, type CallLedger } from "./call-ledger";
export { registerLeadFinder, type LeadFinder } from "./lead-lookup";
export { DISCUSSION_PLACES, PLACE_LABELS, type Place, type DiscussionPost, type DiscussionAsk } from "./ports/discussions";
export { placeVoiceCall, voiceCallStatus, voiceOn, VoiceUnavailable } from "./voice-broadcast";
export type { VoiceAudio, VoiceCallAsk, VoiceOutcome } from "./ports/voice-broadcast";
export { EmailRefused, EmailUnavailable, emailOn, sendBulkEmail } from "./bulk-email";
export type { BulkEmail } from "./ports/bulk-email";
export { BILLS_DEMO, BillRefused, BillsUnavailable, billsOn, pickBillProvider, buyBill, checkBill, verifyBillAccount, type BuyOutcome } from "./bills";
export type { BillKind, BillPurchase, BillState } from "./ports/bills";
export { USSD_DEMO, ussdPartner } from "./ussd";
export type { UssdRequest, UssdProvider } from "./ports/ussd";
export { LOOKUP_BATCH, lookupNumbers } from "./number-lookup";
export type { NumberLookupResult } from "./ports/number-lookup";
