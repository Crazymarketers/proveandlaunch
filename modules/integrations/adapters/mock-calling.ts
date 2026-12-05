import { randomUUID } from "node:crypto";
import type { FullCallingProvider } from "../ports";

/**
 * Calls and texts that go nowhere, for demo mode and tests. Recordings and transcripts are fictional placeholders and
 * every number is in the 555-01xx range set aside for fiction. Nothing is bought, dialled or sent.
 */
const calls = new Map<string, { record: boolean; ended: boolean }>();
const legs = new Map<string, { to: string; hungUp: boolean; recording: boolean; spoken: string[] }>();
/** Tests read what the demo phone was asked to do. */
export const mockLegs = legs;

/** A short silent MP3 frame header, so stored "recordings" are real bytes. */
const FAKE_AUDIO = new Uint8Array([0xff, 0xfb, 0x90, 0x64, ...new Array(60).fill(0)]);

/** The demo calling adapter: fictional calls kept in memory. */
export const mockCalling: FullCallingProvider = {
  async startCall(p) { const callId = "mc-" + randomUUID(); calls.set(callId, { record: p.record, ended: false }); return { callId }; },
  async endCall(callId) { const c = calls.get(callId); if (c) c.ended = true; },
  async getRecording(callId) {
    const c = calls.get(callId);
    return c?.record && c.ended ? { url: `https://recordings.example/${callId}.mp3`, expiresAt: new Date(Date.now() + 3600_000).toISOString() } : null;
  },
  async getTranscript(callId) {
    const c = calls.get(callId);
    return c?.record && c.ended ? { text: "This call may be recorded. (Demo transcript.)" } : null;
  },
  async sendText() { return { messageId: "mt-" + randomUUID() }; },

  async dial(p) { const legId = "ml-" + randomUUID(); legs.set(legId, { to: p.to, hungUp: false, recording: false, spoken: [] }); return { legId }; },
  async speak(legId, text) { legs.get(legId)?.spoken.push(text); },
  async bridge() {},
  async startRecording(legId) { const l = legs.get(legId); if (l) l.recording = true; },
  async hangup(legId) { const l = legs.get(legId); if (l) l.hungUp = true; },
  async fetchRecording() { return { bytes: FAKE_AUDIO, contentType: "audio/mpeg" }; },
  async deleteRecording() {},
  async createAgent() { const id = randomUUID(); return { credentialId: "mcred-" + id, sipUsername: "demo" + id.replace(/-/g, "").slice(0, 16) }; },
  async agentToken() { return { token: "demo-token" }; },
  async deleteAgent() {},
  async searchNumbers(p) {
    const area = /^\d{3}$/.test(p.areaCode ?? "") ? p.areaCode! : "512";
    return Array.from({ length: Math.min(p.limit, 5) }, (_, i) => ({ e164: `+1${area}55501${40 + i * 3}`, locality: "Demo City", region: "TX", texting: true, monthlyCents: 100 }));
  },
  async orderNumber() { return { orderId: "mord-" + randomUUID(), status: "success" }; },
  async releaseNumber() {},
  async createMessagingProfile() { return { profileId: "mprof-" + randomUUID() }; },
  async registerBrand() { return { brandId: "MBRAND" + randomUUID().slice(0, 6).toUpperCase() }; },
  async registerCampaign() { return { campaignId: "MCAMP" + randomUUID().slice(0, 6).toUpperCase() }; },
  async campaignStatus() { return { status: "approved", raw: "MNO_PROVISIONED", reason: null }; },
  async assignNumberToCampaign() {},
  async sendBusinessText(p) { return { messageId: "mt-" + randomUUID(), segments: Math.max(1, Math.ceil(p.body.length / 153)) }; },
};
