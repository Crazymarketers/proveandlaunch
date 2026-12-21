/**
 * Calls, provider-neutral. One row in integrations.calls per call, whichever provider carried it.
 *
 * Click-to-call on the platform's voice account: the server checks the number (opt-out list, national Do Not Call
 * registry, calling hours in the lead's time zone, credits, a working business number), rings the rep's browser phone,
 * and when the rep answers dials the lead. When the lead answers and the business records calls, the consent message
 * plays to the lead first; only after it has finished are the two joined and the recording started, so nothing is ever
 * recorded before the disclosure. On hang-up the minutes are charged from the business's credits.
 *
 * A business's own phone system (RingCentral) writes the same rows through recordExternalCall / recordCallEvent /
 * saveRecording / saveTranscript. Recordings are stored encrypted with the business's own key; transcripts too.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";
import { withSystem } from "@/shared/db/tenant";
import { publish } from "@/shared/events/outbox";
import { attemptCapFor, callingWindow, windowLabel, zoneLabel } from "@/shared/compliance/calling-hours";
import { decryptForTenant, decryptRecording, encryptForTenant, encryptRecording } from "@/shared/security/crypto";
import * as Ledger from "@/modules/billing/ledger";
import { hashSubject, isOptedOut, maskPhone } from "@/modules/privacy";
import { invoke } from "./call";
import type { NormalizedWebhook } from "./catalog";
import { getAdapter, isSwitchedOn } from "./catalog";
import { dncCheck } from "./dnc";
import { activeNumber, agentLogin, priceOf, TelephonyRefused } from "./numbers";
import { asPlatform, enqueue } from "./runtime";
import { sipUri } from "./adapters/telnyx";
import type { LegState } from "./ports";

/** Played at the start of a recorded call, before anyone speaks. */
export const CONSENT_MESSAGE = "Hello. This call may be recorded and transcribed for quality and training.";

/** Why a call can't be placed, with the message and when it next can be. */
export type CallBlock = { code: "not_us" | "opted_out" | "dnc" | "dnc_stale" | "hours" | "attempts" | "no_number" | "credits"; message: string; nextAllowedAt: string | null };

const isLiveVoice = (key: string) => { const d = getAdapter(key); return !!d && key !== "mock" && isSwitchedOn(d); };

/**
 * Why this number can't be called or texted right now, or null. Texts count as calls under the TCPA, so the same checks
 * guard both (docs/industry/sales/RULES.md). The national registry must be fresh (31 days) when real calls or texts go
 * out; in demo mode an empty registry doesn't block.
 */
export async function callBlock(q: Queryable, to: string, opts: { live: boolean; at?: Date }): Promise<CallBlock | null> {
  if (!/^\+1[2-9]\d{9}$/.test(to)) return { code: "not_us", message: "Only US numbers can be called from here.", nextAllowedAt: null };
  if (await isOptedOut(q, { phone: to })) return { code: "opted_out", message: "This person asked not to be contacted.", nextAllowedAt: null };
  const dnc = await dncCheck(q, to);
  if (dnc.listed) return { code: "dnc", message: "This number is on the National Do Not Call Registry.", nextAllowedAt: null };
  if (opts.live && !dnc.fresh) return { code: "dnc_stale", message: "The Do Not Call list needs refreshing before calls can go out. Platform staff have been told.", nextAllowedAt: null };
  const w = callingWindow(to, opts.at);
  if (!w.allowed) {
    // Said in the lead's own time, like "Thu 8:00 AM their time".
    const when = w.nextAllowedAt ? ` You can call from ${w.nextAllowedAt.toLocaleString("en-US", { timeZone: w.zones[0], weekday: "short", hour: "numeric", minute: "2-digit" })} their time.` : "";
    return { code: "hours", message: `It’s outside ${windowLabel(w)} for this person (${zoneLabel(w.zones)}).${when}`, nextAllowedAt: w.nextAllowedAt?.toISOString() ?? null };
  }
  const cap = attemptCapFor(to);
  if (cap !== null && (await attemptsToday(q, to, opts.at)) >= cap) {
    return { code: "attempts", message: `This person has already been called or texted ${cap} times in the last 24 hours, the most their state allows. Try again tomorrow.`, nextAllowedAt: null };
  }
  return null;
}

/**
 * Outbound calls and texts this business made to the number in the 24 hours before `at`. Florida, Oklahoma, Maryland
 * and Oregon allow 3; both tables are indexed on (tenant_id, peer_hash) and RLS limits the count to this business.
 */
async function attemptsToday(q: Queryable, to: string, at = new Date()): Promise<number> {
  const r = await q.query<{ n: number }>(`select (select count(*) from integrations.calls where peer_hash = $1 and direction = 'outbound' and started_at > $2::timestamptz - interval '24 hours')
      + (select count(*) from integrations.texts where peer_hash = $1 and direction = 'outbound' and created_at > $2::timestamptz - interval '24 hours') as n`,
    [hashSubject("phone", to), at]);
  return Number(r.rows[0].n);
}

const tenantOf = async (q: Queryable) => (await q.query<{ t: string }>("select app.current_tenant() t")).rows[0].t;

type CallRow = {
  id: string; tenant_id: string; lead_id: string | null; user_id: string | null; provider_key: string; external_id: string | null; agent_leg_id: string | null;
  direction: "outbound" | "inbound"; number_id: string | null; peer_ct: string | null; peer_masked: string | null; status: string; recorded: boolean;
  consent_source: string | null; consent_at: Date | null; started_at: Date; answered_at: Date | null; ended_at: Date | null; duration_sec: number | null;
  end_reason: string | null; recording_status: string; recording_ref: string | null; transcript_ct: string | null; credits: number;
};
const getCall = async (q: Queryable, id: string, lock = false) =>
  (await q.query<CallRow>(`select * from integrations.calls where id = $1${lock ? " for update" : ""}`, [id])).rows[0] ?? null;

/** A started call, whether it's a demo, and the browser login for it. */
export type StartedCall = { callId: string; demo: boolean; login: { token: string; sipUsername: string } | null };

/**
 * Click-to-call. The caller (the sales module) has already checked the lead is the rep's and not on the business's own
 * do-not-contact list. Throws TelephonyRefused with the reason the rep sees.
 */
export async function startBrowserCall(q: Queryable, p: { leadId: string; userId: string; to: string; numberId?: string | null; at?: Date }): Promise<StartedCall> {
  const tenantId = await tenantOf(q);
  const live = isLiveVoice("Telnyx");
  const block = await callBlock(q, p.to, { live, at: p.at });
  if (block) throw new TelephonyRefused(block.message);
  const number = await activeNumber(q, p.numberId);
  if (!number) throw new TelephonyRefused("Your business has no active phone number. Ask your owner to add one in Company settings.");
  const minute = await priceOf(q, "minute");
  if ((await Ledger.balance(q, tenantId)) < minute) throw new TelephonyRefused("Your business is out of credits. Ask your owner to top up.");
  const recorded = (await q.query<{ record_calls: boolean }>("select record_calls from integrations.telephony_accounts")).rows[0]?.record_calls ?? true;
  const login = await agentLogin(q, p.userId);
  const call = (await q.query<{ id: string }>(`insert into integrations.calls(tenant_id, lead_id, user_id, provider_key, direction, number_id, peer_hash, peer_masked, peer_ct, status, recorded)
    values ($1,$2,$3,'pending','outbound',$4,$5,$6,null,'dialing',$7) returning id`,
    [tenantId, p.leadId, p.userId, number.id, hashSubject("phone", p.to), maskPhone(p.to), recorded])).rows[0];
  await q.query("update integrations.calls set peer_ct = $2 where id = $1", [call.id, encryptForTenant(p.to, tenantId, `${call.id}:peer`)]);
  const state: LegState = { tenant: tenantId, call: call.id, leg: "agent" };
  const r = await invoke(q, "calling", "dial", [{ to: sipUri(login.sipUsername), from: number.e164, state, timeoutSecs: 30 }], { payload: { callId: call.id, leg: "agent" } });
  await q.query("update integrations.calls set provider_key = $2, agent_leg_id = $3 where id = $1", [call.id, r.providerKey, r.value.legId]);
  await publish(q, { type: "call.started", payload: { callId: call.id, leadId: p.leadId, recorded } });
  const demo = r.providerKey === "mock";
  // The demo phone has no browser leg to answer: play the call through to "talking" at once.
  if (demo) for (const kind of ["answered:agent", "answered:lead", "speak_ended:lead"] as const) await demoEvent(q, tenantId, call.id, kind);
  return { callId: call.id, demo, login: demo ? null : { token: login.token, sipUsername: login.sipUsername } };
}

/** The rep hangs up from the page (the browser phone also hangs up its own leg; both are harmless twice). */
export async function hangUpCall(q: Queryable, p: { callId: string; userId: string }): Promise<void> {
  const c = await getCall(q, p.callId);
  if (!c || c.user_id !== p.userId) throw new TelephonyRefused("That call isn’t yours");
  if (["completed", "failed", "blocked"].includes(c.status)) return;
  if (c.provider_key === "mock") { await demoEvent(q, c.tenant_id, c.id, "hangup:lead"); return; }
  for (const leg of [c.external_id, c.agent_leg_id]) if (leg) await invoke(q, "calling", "hangup", [leg], { only: c.provider_key, payload: { callId: c.id } }).catch(() => undefined);
}

async function demoEvent(q: Queryable, tenantId: string, callId: string, what: `${"answered" | "speak_ended" | "hangup"}:${"agent" | "lead"}`) {
  const c = (await getCall(q, callId))!;
  const [kind, leg] = what.split(":") as ["answered" | "speak_ended" | "hangup", "agent" | "lead"];
  const legId = leg === "agent" ? c.agent_leg_id : c.external_id;
  await onCallEvent(q, tenantId, "mock", { eventId: `demo:${callId}:${what}`, kind: kind === "speak_ended" ? "call.speak_ended" : kind === "hangup" ? "call.hangup" : "call.answered",
    externalId: legId ?? "", at: new Date().toISOString(), detail: { legId: legId ?? undefined, state: { tenant: tenantId, call: callId, leg }, hangupCause: kind === "hangup" ? "normal_clearing" : undefined } });
  if (kind === "hangup" && c.recorded) {
    await onCallEvent(q, tenantId, "mock", { eventId: `demo:${callId}:rec`, kind: "call.recording_saved", externalId: legId ?? "", at: new Date().toISOString(),
      detail: { legId: legId ?? undefined, state: { tenant: tenantId, call: callId, leg: "lead" }, recordingId: `demo-${callId}`, recordingUrl: `https://recordings.example/${callId}.mp3` } });
    await onCallEvent(q, tenantId, "mock", { eventId: `demo:${callId}:tx`, kind: "call.transcribed", externalId: legId ?? "", at: new Date().toISOString(),
      detail: { legId: legId ?? undefined, state: { tenant: tenantId, call: callId, leg: "lead" }, recordingId: `demo-${callId}`,
        transcript: `${CONSENT_MESSAGE} Rep: Thanks for picking up, do you have two minutes? Lead: Sure, but we're busy until next quarter. (Demo transcript.)` } });
  }
}

const OUTCOME = (c: CallRow, cause?: string) => c.answered_at ? "connected" : /busy/i.test(cause ?? "") ? "busy" : /timeout|no_answer|cancel/i.test(cause ?? "") ? "no_answer" : "failed";

/** Ends a call once: duration, minutes charged, the dialled number forgotten, call.completed published. */
async function finishCall(q: Queryable, c: CallRow, p: { at: Date; cause?: string; durationSec?: number }): Promise<boolean> {
  const answered = c.answered_at;
  const dur = p.durationSec ?? (answered ? Math.max(0, Math.round((+p.at - +answered) / 1000)) : 0);
  const minutes = dur > 0 ? Math.ceil(dur / 60) : 0;
  // Minutes are charged only on the platform's own voice account; a business's own phone system bills the business directly.
  const ours = c.provider_key !== "mock" && getAdapter(c.provider_key)?.ownership === "platform";
  const credits = !ours || !minutes ? 0 : minutes * (await priceOf(q, "minute"));
  const done = await q.query(`update integrations.calls set status = case when answered_at is not null or $3 > 0 then 'completed' else 'failed' end, ended_at = $2, duration_sec = $3,
    end_reason = $4, credits = $5, peer_ct = null where id = $1 and status not in ('completed','failed','blocked')`, [c.id, p.at, Math.min(dur, 86400), (p.cause ?? "").slice(0, 60) || null, credits]);
  if (!done.rowCount) return false;
  if (credits) await Ledger.addEntry(q, { tenantId: c.tenant_id, delta: -credits, reason: `Call, ${minutes} min${c.peer_masked ? ` (${c.peer_masked})` : ""}`, kind: "usage", actorUserId: null, op: "minute", units: minutes });
  await publish(q, { type: "call.completed", payload: { leadId: c.lead_id, callId: c.id, durationSec: dur, outcome: OUTCOME(c, p.cause) } });
  return true;
}

/**
 * The call-control state machine, for one signed provider event that carries our leg state. Runs as the business.
 * Every step checks the event's leg is the one we placed for that call, so a stray or replayed event changes nothing.
 */
export async function onCallEvent(q: Queryable, tenantId: string, providerKey: string, e: NormalizedWebhook): Promise<"published" | "ignored" | "duplicate"> {
  const s = e.detail.state;
  const c = s ? await getCall(q, s.call, true) : null;
  const legOk = !!c && !!s && c.provider_key === providerKey && (s.leg === "agent" ? c.agent_leg_id === e.detail.legId : c.external_id === e.detail.legId || e.kind === "call.recording_saved" || e.kind === "call.transcribed");
  const claimed = (await q.query<{ ok: boolean }>("select integrations.claim_webhook($1, $2, $3, $4, $5) ok", [providerKey, e.eventId, tenantId, e.kind, legOk ? "published" : "ignored"])).rows[0].ok;
  if (!claimed) return "duplicate";
  if (!c || !s || !legOk) return "ignored";
  const at = new Date(e.at);
  const only = c.provider_key;
  const act = <O extends "dial" | "speak" | "bridge" | "startRecording" | "hangup">(op: O, args: Parameters<typeof invoke<"calling", O>>[3]) =>
    invoke(q, "calling", op, args, { only, payload: { callId: c.id } });

  switch (e.kind) {
    case "call.answered":
      if (s.leg === "agent" && c.status === "dialing") {
        // The rep picked up: now ring the lead, joined to the rep's leg.
        const to = c.peer_ct ? decryptForTenant(c.peer_ct, tenantId, `${c.id}:peer`) : null;
        const from = c.number_id ? (await q.query<{ e164: string }>("select e164 from integrations.phone_numbers where id = $1", [c.number_id])).rows[0]?.e164 : null;
        if (!to || !from) { await act("hangup", [c.agent_leg_id!]); return "ignored"; }
        const r = await act("dial", [{ to, from, state: { tenant: tenantId, call: c.id, leg: "lead" }, link: c.agent_leg_id!, timeoutSecs: 30 }]);
        await q.query("update integrations.calls set external_id = $2, status = 'ringing' where id = $1", [c.id, r.value.legId]);
      } else if (s.leg === "lead" && c.status === "ringing") {
        await q.query("update integrations.calls set status = 'answered', answered_at = $2 where id = $1", [c.id, at]);
        await publish(q, { type: "call.answered", payload: { callId: c.id, leadId: c.lead_id } });
        // Recorded calls: the lead hears the disclosure before anything is joined or recorded.
        if (c.recorded) await act("speak", [c.external_id!, CONSENT_MESSAGE]);
        else await act("bridge", [c.external_id!, c.agent_leg_id!]);
      }
      return "published";
    case "call.speak_ended":
      if (s.leg === "lead" && c.recorded && !c.consent_at && c.status === "answered") {
        await q.query("update integrations.calls set consent_source = 'played', consent_at = $2 where id = $1", [c.id, at]);
        await act("bridge", [c.external_id!, c.agent_leg_id!]);
        await act("startRecording", [c.external_id!]);
      }
      return "published";
    case "call.hangup": {
      const other = s.leg === "agent" ? c.external_id : c.agent_leg_id;
      if (other && !["completed", "failed"].includes(c.status)) await act("hangup", [other]).catch(() => undefined);
      await finishCall(q, c, { at, cause: e.detail.hangupCause });
      return "published";
    }
    case "call.recording_saved":
      if (!c.recorded || !c.consent_at || !e.detail.recordingUrl) {
        // Never keep audio we had no disclosure for: drop the provider's copy.
        if (e.detail.recordingId) await invoke(q, "calling", "deleteRecording", [e.detail.recordingId], { only }).catch(() => undefined);
        return "ignored";
      }
      await q.query("update integrations.calls set recording_status = 'pending' where id = $1 and recording_status = 'none'", [c.id]);
      if (only === "mock") await fetchAndStore(q, c.id, only, e.detail.recordingUrl, e.detail.recordingId ?? null);
      else await asPlatform((pq) => enqueue(pq, { providerKey: only, operation: "calling.saveRecording", payload: { tenantId, callId: c.id, url: e.detail.recordingUrl, recordingId: e.detail.recordingId ?? null }, maxAttempts: 5 }));
      return "published";
    case "call.transcribed":
      if (!c.recorded || !c.consent_at || !e.detail.transcript) return "ignored";
      await saveTranscript(q, { callId: c.id, text: e.detail.transcript });
      return "published";
    default:
      return "ignored";
  }
}

// ---------- Recordings and transcripts ----------

type Bucket = { put(k: string, v: Uint8Array): Promise<unknown>; get(k: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>; delete(k: string): Promise<void> };
/** The Worker binds an R2 bucket here when one is configured (worker.ts); otherwise recordings stay in Postgres, encrypted. */
const bucket = () => (globalThis as { __recordingsBucket?: Bucket }).__recordingsBucket ?? null;

/**
 * Stores a call's recording: the audio itself (encrypted with the business's key) or, for a business's own phone system
 * that keeps recordings there, the provider's reference. Refuses a recorded call with no consent on record.
 */
export async function saveRecording(q: Queryable, p: { callId: string } & ({ bytes: Uint8Array; contentType: "audio/mpeg" | "audio/wav" } | { providerRef: string })): Promise<void> {
  const c = await getCall(q, p.callId, true);
  if (!c) throw new Error("Unknown call");
  if (!c.consent_source) throw new Error("A recording can't be kept for a call with no recording disclosure on record");
  if ("providerRef" in p) {
    await q.query("update integrations.calls set recorded = true, recording_status = 'provider', recording_ref = $2 where id = $1", [c.id, p.providerRef.slice(0, 300)]);
  } else {
    if (p.bytes.length > 50_000_000) throw new Error("Recording is larger than 50 MB");
    const enc = encryptRecording(p.bytes, c.tenant_id, c.id);
    const b = bucket();
    let ref = `db:${c.id}`;
    if (b) { ref = `r2:${c.tenant_id}/${c.id}`; await b.put(ref.slice(3), enc); }
    else await q.query(`insert into integrations.call_recordings(call_id, tenant_id, content_type, ciphertext) values ($1,$2,$3,$4)
      on conflict (call_id) do update set ciphertext = excluded.ciphertext, content_type = excluded.content_type`, [c.id, c.tenant_id, p.contentType, enc]);
    await q.query("update integrations.calls set recorded = true, recording_status = 'stored', recording_ref = $2, recording_bytes = $3 where id = $1", [c.id, ref, p.bytes.length]);
  }
  await publish(q, { type: "call.recording_saved", payload: { callId: c.id, leadId: c.lead_id } });
}

async function fetchAndStore(q: Queryable, callId: string, providerKey: string, url: string, recordingId: string | null): Promise<void> {
  const r = await invoke(q, "calling", "fetchRecording", [url], { only: providerKey, payload: { callId } });
  await saveRecording(q, { callId, bytes: r.value.bytes, contentType: r.value.contentType });
  // Our encrypted copy is the one kept; the provider's copy is deleted (best effort; retried by the provider's own retention).
  if (recordingId) await invoke(q, "calling", "deleteRecording", [recordingId], { only: providerKey, payload: { callId } }).catch(() => undefined);
}

/** Scheduled job: downloads a finished recording into our encrypted store. */
export async function saveRecordingJob(job: { providerKey: string; payload: Record<string, unknown> }): Promise<void> {
  const { tenantId, callId, url, recordingId } = job.payload as { tenantId: string; callId: string; url: string; recordingId: string | null };
  await withSystem(tenantId, async (q) => {
    const c = await getCall(q, callId);
    if (!c || c.recording_status === "stored") return;
    try { await fetchAndStore(q, callId, job.providerKey, url, recordingId); }
    catch (e) { await q.query("update integrations.calls set recording_status = 'failed' where id = $1", [callId]); throw e; }
  });
}

/** Saves the call's transcript, encrypted with the business's key, and hands it to the assistant for a summary. */
export async function saveTranscript(q: Queryable, p: { callId: string; text: string }): Promise<void> {
  const c = await getCall(q, p.callId, true);
  if (!c) throw new Error("Unknown call");
  if (!c.consent_source) throw new Error("A transcript can't be kept for a call with no recording disclosure on record");
  const text = p.text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").slice(0, 100_000);
  await q.query("update integrations.calls set transcript_ct = $2, transcript_at = now() where id = $1", [c.id, encryptForTenant(text, c.tenant_id, `${c.id}:transcript`)]);
  await publish(q, { type: "call.transcribed", payload: { callId: c.id, leadId: c.lead_id } });
}

/** A call's transcript, decrypted, with its lead and rep. */
export async function transcriptFor(q: Queryable, callId: string): Promise<{ text: string; leadId: string | null; userId: string | null } | null> {
  const c = await getCall(q, callId);
  if (!c?.transcript_ct) return null;
  return { text: decryptForTenant(c.transcript_ct, c.tenant_id, `${c.id}:transcript`), leadId: c.lead_id, userId: c.user_id };
}

/** Recordings kept by a business's own phone system ("provider"): fetched on playback by the provider that holds them. */
type ProviderRecording = (q: Queryable, ref: string) => Promise<{ body: ArrayBuffer; contentType: string } | null>;
const providerRecordings = new Map<string, ProviderRecording>();
/** Registers how to fetch recordings a provider keeps itself. */
export function registerProviderRecording(providerKey: string, fetch: ProviderRecording) { providerRecordings.set(providerKey, fetch); }

/** A call's recording bytes, decrypted (or fetched from the provider). */
export async function recordingFor(q: Queryable, callId: string): Promise<{ bytes: Buffer; contentType: string } | null> {
  const c = await getCall(q, callId);
  if (c?.recording_status === "provider" && c.recording_ref) {
    const r = await providerRecordings.get(c.provider_key)?.(q, c.recording_ref);
    return r ? { bytes: Buffer.from(r.body), contentType: r.contentType } : null;
  }
  if (!c || c.recording_status !== "stored" || !c.recording_ref) return null;
  if (c.recording_ref.startsWith("r2:")) {
    const o = await bucket()?.get(c.recording_ref.slice(3));
    return o ? { bytes: decryptRecording(new Uint8Array(await o.arrayBuffer()), c.tenant_id, c.id), contentType: "audio/mpeg" } : null;
  }
  const r = (await q.query<{ ciphertext: Buffer; content_type: string }>("select ciphertext, content_type from integrations.call_recordings where call_id = $1", [c.id])).rows[0];
  return r ? { bytes: decryptRecording(r.ciphertext, c.tenant_id, c.id), contentType: r.content_type } : null;
}

/** A call as the lead page shows it. */
export type CallView = { id: string; leadId: string | null; userId: string | null; direction: "outbound" | "inbound"; status: string; peer: string | null; recorded: boolean;
  consent: boolean; startedAt: Date; durationSec: number | null; outcome: string | null; recording: "none" | "pending" | "stored" | "provider" | "failed" | "deleted"; transcript: boolean };
/** A lead's calls, newest first. */
export async function callsForLead(q: Queryable, leadId: string, limit = 20): Promise<CallView[]> {
  const r = await q.query<CallRow & { transcript_at: Date | null }>("select * from integrations.calls where lead_id = $1 order by started_at desc limit $2", [leadId, limit]);
  return r.rows.map((c) => ({ id: c.id, leadId: c.lead_id, userId: c.user_id, direction: c.direction, status: c.status, peer: c.peer_masked, recorded: c.recorded,
    consent: !!c.consent_source, startedAt: c.started_at, durationSec: c.duration_sec, outcome: c.status === "completed" || c.status === "failed" ? OUTCOME(c, c.end_reason ?? undefined) : null,
    recording: c.recording_status as CallView["recording"], transcript: !!c.transcript_ct }));
}
/**
 * The business's latest calls, newest first, for the Conversations screen. Row-level security keeps a salesperson to
 * their own calls; the owner sees the team's. Numbers come back masked only.
 */
export async function recentCalls(q: Queryable, limit = 200): Promise<CallView[]> {
  const r = await q.query<CallRow>("select * from integrations.calls where status <> 'blocked' order by started_at desc limit $1", [Math.min(Math.max(limit, 1), 500)]);
  return r.rows.map((c) => ({ id: c.id, leadId: c.lead_id, userId: c.user_id, direction: c.direction, status: c.status, peer: c.peer_masked, recorded: c.recorded,
    consent: !!c.consent_source, startedAt: c.started_at, durationSec: c.duration_sec, outcome: c.status === "completed" || c.status === "failed" ? OUTCOME(c, c.end_reason ?? undefined) : null,
    recording: c.recording_status as CallView["recording"], transcript: !!c.transcript_ct }));
}
/** One call, or null. */
export async function callById(q: Queryable, callId: string): Promise<CallView | null> {
  const c = await getCall(q, callId);
  if (!c) return null;
  return (await callsForLead(q, c.lead_id ?? "00000000-0000-0000-0000-000000000000", 50)).find((x) => x.id === callId)
    ?? { id: c.id, leadId: c.lead_id, userId: c.user_id, direction: c.direction, status: c.status, peer: c.peer_masked, recorded: c.recorded, consent: !!c.consent_source,
      startedAt: c.started_at, durationSec: c.duration_sec, outcome: null, recording: c.recording_status as CallView["recording"], transcript: !!c.transcript_ct };
}

// ---------- A business's own phone system writes the same rows (shared contract) ----------

/**
 * Records a call carried by another provider. With `callId`, adopts the click-to-call row we already created (same
 * business, same rep, still dialling or ringing) instead of inserting a second one. Returns our call id.
 */
export async function recordExternalCall(q: Queryable, p: { providerKey: string; externalId: string; direction: "outbound" | "inbound"; leadId: string | null; userId: string | null;
  startedAt: Date | string; callId?: string; peer?: string | null }): Promise<string> {
  const tenantId = await tenantOf(q);
  // Platform-level webhooks find the business through this link (as for every provider record).
  const link = (id: string) => q.query(`insert into integrations.external_refs(tenant_id, provider_key, external_id, entity, our_id, subject_hashes) values ($1,$2,$3,'call',$4,$5)
    on conflict (tenant_id, provider_key, external_id) do update set entity = 'call', our_id = excluded.our_id`,
    [tenantId, p.providerKey, p.externalId.slice(0, 200), id, p.peer ? [hashSubject("phone", p.peer)] : []]).then(() => id);
  if (p.callId) {
    const adopted = await q.query<{ id: string }>(`update integrations.calls set provider_key = $2, external_id = $3 where id = $1 and status in ('dialing','ringing')
      and user_id is not distinct from $4 returning id`, [p.callId, p.providerKey, p.externalId.slice(0, 200), p.userId]);
    if (adopted.rows[0]) return link(adopted.rows[0].id);
  }
  const r = await q.query<{ id: string }>(`insert into integrations.calls(tenant_id, lead_id, user_id, provider_key, external_id, direction, peer_hash, peer_masked, status, started_at)
    values ($1,$2,$3,$4,$5,$6,$7,$8,'ringing',$9) on conflict (tenant_id, provider_key, external_id) do update set lead_id = coalesce(integrations.calls.lead_id, excluded.lead_id) returning id`,
    [tenantId, p.leadId, p.userId, p.providerKey, p.externalId.slice(0, 200), p.direction, p.peer ? hashSubject("phone", p.peer) : null, p.peer ? maskPhone(p.peer) : null, new Date(p.startedAt)]);
  return link(r.rows[0].id);
}

/** A provider-carried call answered or ended. `consent` records that the provider played its own recording announcement. */
export async function recordCallEvent(q: Queryable, p: { providerKey: string; externalId: string; kind: "answered" | "completed"; at: Date | string; durationSec?: number;
  hangupCause?: string; consent?: "provider_announcement" }): Promise<string | null> {
  const c = (await q.query<CallRow>("select * from integrations.calls where provider_key = $1 and external_id = $2 for update", [p.providerKey, p.externalId])).rows[0];
  if (!c) return null;
  const at = new Date(p.at);
  if (p.consent && !c.consent_source) await q.query("update integrations.calls set recorded = true, consent_source = $2, consent_at = $3 where id = $1", [c.id, p.consent, at]);
  if (p.kind === "answered") {
    const r = await q.query("update integrations.calls set status = 'answered', answered_at = coalesce(answered_at, $2) where id = $1 and status in ('dialing','ringing')", [c.id, at]);
    if (r.rowCount) await publish(q, { type: "call.answered", payload: { callId: c.id, leadId: c.lead_id } });
  } else {
    await finishCall(q, { ...c, answered_at: c.answered_at ?? ((p.durationSec ?? 0) > 0 ? new Date(+at - (p.durationSec ?? 0) * 1000) : null) }, { at, cause: p.hangupCause, durationSec: p.durationSec });
  }
  return c.id;
}
