/**
 * Where a business's own phone system (RingCentral) hands its calls: the shared call record in telephony.ts, the same
 * rows, timeline entries, AI summary and outcome tag as every other calling provider. A provider adapter only talks to
 * this interface, so it never writes call records of its own; tests swap it to watch what an adapter hands over.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";
import { invoke } from "./call";
import * as T from "./telephony";

/**
 * What a business's own phone system hands each call to: the shared call record, so every provider's calls look
 * the same.
 */
export type CallLedger = {
  /** A click-to-call: places it on the provider and records the call for this rep and lead. Returns our call id and the provider's id. */
  startCall(q: Queryable, p: { leadId: string; to: string; from: string; providerKey: string; userId: string }): Promise<{ callId: string | null; externalId: string }>;
  /** A call the provider told us about (dialled from their app, inbound, or our click-to-call's real session). Returns our call id, or null to skip it. */
  recordExternalCall(q: Queryable, p: { providerKey: string; externalId: string; direction: "inbound" | "outbound"; leadId: string | null; userId: string | null;
    startedAt: string; callId?: string; phone: string }): Promise<string | null>;
  /** `consent` says the provider played its own recording announcement on this call (the owner confirmed it's on). */
  recordCallEvent(q: Queryable, p: { providerKey: string; externalId: string; callRef: string; kind: "answered" | "completed"; at: string; durationSec?: number; hangupCause?: string;
    consent?: "provider_announcement" }): Promise<void>;
  /** The recording stays with the provider; `providerRef` is fetched on playback with the rep's own sign-in. */
  saveRecording(q: Queryable, p: { callRef: string; providerRef: string; consentSource: "provider_announcement" }): Promise<void>;
  saveTranscript(q: Queryable, p: { callRef: string; text: string; providerSummary?: string | null; nextSteps?: string[] }): Promise<void>;
};

const shared: CallLedger = {
  async startCall(q, p) {
    const r = await invoke(q, "calling", "startCall", [{ to: p.to, from: p.from, record: true }], { only: p.providerKey, payload: { leadId: p.leadId } });
    const callId = await T.recordExternalCall(q, { providerKey: r.providerKey, externalId: r.value.callId, direction: "outbound", leadId: p.leadId, userId: p.userId, startedAt: new Date(), peer: p.to });
    return { callId, externalId: r.value.callId };
  },
  recordExternalCall: (q, p) => T.recordExternalCall(q, { providerKey: p.providerKey, externalId: p.externalId, direction: p.direction, leadId: p.leadId, userId: p.userId,
    startedAt: p.startedAt, callId: p.callId, peer: p.phone }),
  async recordCallEvent(q, p) {
    await T.recordCallEvent(q, { providerKey: p.providerKey, externalId: p.externalId, kind: p.kind, at: p.at, durationSec: p.durationSec, hangupCause: p.hangupCause, consent: p.consent });
  },
  saveRecording: (q, p) => T.saveRecording(q, { callId: p.callRef, providerRef: p.providerRef }),
  // The provider's own summary isn't kept: the assistant writes ours from the transcript for the rep to confirm.
  saveTranscript: (q, p) => T.saveTranscript(q, { callId: p.callRef, text: p.text }),
};

let current: CallLedger = shared;
/** Where adapters record each provider call (cost and outcome). */
export const callLedger = (): CallLedger => current;
/** Tests use this to watch what an adapter hands over. */
export function setCallLedger(l?: CallLedger) { current = l ?? shared; }
