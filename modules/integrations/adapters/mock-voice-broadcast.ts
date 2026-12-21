/**
 * Voice broadcasts that ring nobody, for demo mode and tests. Outcomes are decided from the number's last digit so a
 * test can expect them (0-6 answered, 7 no answer, 8 busy, 9 failed). Nothing is dialled.
 */
import type { VoiceBroadcastProvider, VoiceOutcome } from "../ports";

const placed = new Map<string, { to: string; seconds: number; outcome: VoiceOutcome }>();
/** Tests read what the demo was asked to ring. */
export const mockVoiceCalls = placed;

const outcomeFor = (to: string): VoiceOutcome => ({ "7": "no_answer", "8": "busy", "9": "failed" } as Record<string, VoiceOutcome>)[to.slice(-1)] ?? "answered";

/** The demo voice broadcast adapter: calls kept in memory, answered at once. */
export const mockVoiceBroadcast: VoiceBroadcastProvider = {
  async placeCall(ask) {
    const providerRef = "mv-" + ask.ref;
    if (!placed.has(providerRef)) {
      const outcome = outcomeFor(ask.to);
      placed.set(providerRef, { to: ask.to, outcome, seconds: outcome === "answered" ? (ask.audio.kind === "tts" ? Math.max(3, Math.ceil(ask.audio.text.length / 14)) : 20) : 0 });
    }
    return { value: { providerRef }, units: 0 };
  },
  async callStatus(ref) {
    const c = placed.get(ref);
    return { value: c ? { outcome: c.outcome, seconds: c.seconds } : { outcome: "failed", seconds: null }, units: 0 };
  },
  async sync() { return { balance: null, balanceLabel: "Demo: nobody is called", rateLimitPct: null }; },
};
