import { createHash } from "node:crypto";
import type { OutreachActivity, OutreachProvider, Sequence } from "../ports";
import { z } from "zod";
import { hmacSha256Verify } from "@/shared/security/webhook-signature";
import type { NormalizedWebhook, WebhookSpec } from "../catalog";

/** Email sequences on fictional in-memory state. Ids are stable per email so tests and demos are repeatable. */
type MockProspect = { sequences: Map<string, "active" | "paused" | "finished">; activity: OutreachActivity[] };
const prospects = new Map<string, MockProspect>();
const idFor = (email: string) => "mo-" + createHash("sha256").update(email.trim().toLowerCase()).digest("hex").slice(0, 16);
/** Sample sequences, so the screens work with no account connected. Nothing is ever sent. */
export const MOCK_SEQUENCES: Sequence[] = [
  { id: "demo-intro", name: "Intro · 3 emails over 10 days", active: true, firstStepId: "demo-intro-1" },
  { id: "demo-followup", name: "Follow-up after a call", active: true, firstStepId: "demo-followup-1" },
  { id: "demo-paused", name: "Old offer (paused)", active: false, firstStepId: "demo-paused-1" },
];
const known = (externalId: string) => { const p = prospects.get(externalId); if (!p) throw new Error("Unknown prospect"); return p; };
const set = (status: "active" | "paused" | "finished") => async (externalId: string, sequenceId: string) => {
  const p = known(externalId);
  for (const id of sequenceId ? [sequenceId] : [...p.sequences.keys()]) if (p.sequences.has(id)) p.sequences.set(id, status);
  if (status === "paused") p.activity.push({ at: new Date().toISOString(), kind: "paused", sequenceId });
  if (status === "finished") p.activity.push({ at: new Date().toISOString(), kind: "finished", sequenceId });
};

/** The demo email sequence adapter. */
export const mockOutreach: OutreachProvider = {
  async listSequences() { return MOCK_SEQUENCES; },
  async sequenceReadiness(sequenceId) {
    if (!MOCK_SEQUENCES.some((s) => s.id === sequenceId)) throw new Error("Unknown sequence");
    return { mailboxes: 2, dailyLimit: 80, remainingToday: 64, unsubscribeLink: sequenceId !== "demo-paused" };
  },
  async upsertProspect(p) {
    const externalId = idFor(p.email);
    if (!prospects.has(externalId)) prospects.set(externalId, { sequences: new Map(), activity: [] });
    return { externalId };
  },
  async addToSequence(externalId, sequenceId) {
    const p = known(externalId);
    p.sequences.set(sequenceId, "active");
    p.activity.push({ at: new Date().toISOString(), kind: "sent", sequenceId });
  },
  pauseProspect: set("paused"),
  resumeProspect: set("active"),
  removeProspect: set("finished"),
  async getActivity(externalId, since) {
    return (prospects.get(externalId)?.activity ?? []).filter((a) => a.at >= since);
  },
  async blockAddress() {},
  async registerWebhook() { return { id: "mock-webhook" }; },
  async webhookHealthy() { return true; },
};

// ---------- Webhooks (the mock providers' format; used by tests and demos) ----------

const MockEvent = z.object({
  id: z.string().min(1).max(200), type: z.string().max(40), externalId: z.string().min(1).max(200), at: z.string().max(40),
  threadId: z.string().max(200).optional(), email: z.string().max(320).optional(), phone: z.string().max(40).optional(), channel: z.enum(["email", "sms", "call"]).optional(),
  durationSec: z.number().int().min(0).max(86_400).optional(), outcome: z.string().max(40).optional(),
});
const KINDS = ["call.completed", "email.replied", "prospect.unsubscribed", "email.sent", "email.opened", "email.clicked", "email.bounced", "sequence.outcome_changed", "sequence.finished"] as const;

/** Signed as hex HMAC-SHA256 of "<x-mock-timestamp>.<body>" in x-mock-signature. */
export const mockWebhook: WebhookSpec = {
  verify: (raw, headers, secret) => hmacSha256Verify(raw, headers.get("x-mock-signature"), secret, headers.get("x-mock-timestamp")),
  parse(raw): NormalizedWebhook[] {
    const body = z.object({ events: z.array(MockEvent).min(1).max(100) }).parse(JSON.parse(raw));
    return body.events.map((e) => ({
      eventId: e.id, externalId: e.externalId, at: e.at,
      kind: (KINDS as readonly string[]).includes(e.type) ? (e.type as NormalizedWebhook["kind"]) : "other",
      detail: { threadId: e.threadId, email: e.email, phone: e.phone, channel: e.channel, durationSec: e.durationSec, outcome: e.outcome },
    }));
  },
};
