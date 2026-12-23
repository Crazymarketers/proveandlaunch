/**
 * The voice broadcast contract (BetaSMS spec phase 5, "voice SMS"): play one recorded or spoken message to a phone
 * number and say how the call went. One contract so any number of voice providers can carry it, in a failover order
 * (owner's rule, 20 Dec 2026: every capability supports multiple providers). Separate from calling.ts, which is a
 * salesperson's live call: a broadcast has no agent, no bridge and no recording of the person who answers.
 */

import type { CallOpts, Metered } from "./common";
import type { Sync } from "./data";

/** What to play: text a voice reads out, or an audio file the business uploaded (already checked: MP3 or WAV). */
export type VoiceAudio = { kind: "tts"; text: string; language: string; voice: "female" | "male" } | { kind: "file"; mime: "audio/mpeg" | "audio/wav"; bytes: Uint8Array };
/** One call to place. `to` is full international digits; `ref` is ours, so a retried request never rings twice. */
export type VoiceCallAsk = { to: string; callerId: string | null; audio: VoiceAudio; ref: string };
/** How a call ended, in our words. "queued" while the provider hasn't finished it. */
export type VoiceOutcome = "queued" | "answered" | "no_answer" | "busy" | "failed";
/** A call's state: its outcome and the seconds the message played (for billing checks), when known. */
export type VoiceCallStatus = { outcome: VoiceOutcome; seconds: number | null };

/** A voice broadcast provider. */
export interface VoiceBroadcastProvider {
  /** Places one call; returns the provider's id for it. Must be idempotent on ask.ref. */
  placeCall(ask: VoiceCallAsk, o: CallOpts): Promise<Metered<{ providerRef: string }>>;
  /** How a call went. */
  callStatus(providerRef: string, o: CallOpts): Promise<Metered<VoiceCallStatus>>;
  /** Checks access without spending anything. */
  sync(o: CallOpts): Promise<Sync>;
}
