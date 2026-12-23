/**
 * Telnyx behind the calling contract (developers.telnyx.com, read 2026-12-04). The super admin holds one Telnyx
 * account; each business gets its own numbers, its own messaging profile (carriers' STOP blocks apply per profile) and
 * a browser phone login per rep. Base https://api.telnyx.com/v2, `Authorization: Bearer <key>` from the vault.
 *
 *  - dial                → POST   /calls {connection_id, to, from, client_state, link_to, timeout_secs, command_id}
 *  - speak / bridge / startRecording / hangup → POST /calls/{id}/actions/{speak|bridge|record_start|hangup}
 *  - fetchRecording      → GET    the signed recording address from call.recording.saved (Telnyx or its S3 bucket only)
 *  - deleteRecording     → DELETE /recordings/{id}
 *  - createAgent / agentToken / deleteAgent → POST /telephony_credentials, POST /telephony_credentials/{id}/token, DELETE
 *  - searchNumbers       → GET    /available_phone_numbers   orderNumber → POST /number_orders   releaseNumber → DELETE /phone_numbers/{id}
 *  - createMessagingProfile → POST /messaging_profiles       sendBusinessText → POST /messages
 *  - registerBrand / registerCampaign / campaignStatus / assignNumberToCampaign → /10dlc/brand, /10dlc/campaignBuilder,
 *    /10dlc/phoneNumberCampaign
 *
 * Webhooks are signed with Ed25519 over "<telnyx-timestamp>|<raw body>" with the account's public key (stored in place
 * of a signing secret), and refused when older than 5 minutes. Everything Telnyx returns is untrusted: validated, trimmed
 * and mapped into our own terms here. Never logged with a number or a key.
 */
import "server-only";
import { createPublicKey, verify as edVerify } from "node:crypto";
import { z } from "zod";
import { ProviderError } from "../errors";
import { Unsupported, type CallOpts, type FullCallingProvider, type LegState } from "../ports";
import type { NormalizedWebhook, WebhookKind, WebhookSpec } from "../catalog";
import type { Http } from "./apollo";

/** Adapter key for Telnyx calling and texting. */
export const TELNYX_KEY = "Telnyx";
/** The calling provider's API base URL. */
export const TELNYX_BASE = "https://api.telnyx.com/v2";
/** How old (in seconds) a signed webhook may be before it is refused as a replay. */
export const TOLERANCE_SEC = 300;
/** Where a WebRTC login is reached when we dial it. */
export const sipUri = (username: string) => `sip:${username}@sip.telnyx.com`;

const clip = (s: unknown, n: number) => String(s ?? "").replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, n);
const E164 = /^\+[1-9][0-9]{6,14}$/;

/** Our state on every leg: which business, which of our calls, which side. Echoed back by Telnyx on that leg's events. */
export const encodeState = (s: LegState) => Buffer.from(JSON.stringify({ t: s.tenant, c: s.call, l: s.leg })).toString("base64");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Reads the call-leg state we attached to a call, or null when it isn't ours. */
export function decodeState(v: unknown): LegState | null {
  if (typeof v !== "string" || v.length > 400) return null;
  try {
    const j = JSON.parse(Buffer.from(v, "base64").toString("utf8")) as { t?: unknown; c?: unknown; l?: unknown };
    if (typeof j.t !== "string" || typeof j.c !== "string" || !UUID.test(j.t) || !UUID.test(j.c) || (j.l !== "agent" && j.l !== "lead")) return null;
    return { tenant: j.t, call: j.c, leg: j.l };
  } catch { return null; }
}

/** Thrown when the carrier refuses a text because the person replied STOP to this business (Telnyx error 40300). */
export class RecipientBlocked extends ProviderError {
  constructor() { super("bad_request", "The recipient has opted out of texts from this number"); }
}

function failure(status: number, body: string, retryAfter: string | null, key: string): ProviderError {
  let msg = `Telnyx answered ${status}`;
  let code = "";
  try {
    const e = (JSON.parse(body) as { errors?: { code?: unknown; title?: unknown; detail?: unknown }[] }).errors?.[0];
    if (e) { code = clip(e.code, 10); msg = `${msg} ${code}: ${clip(e.title, 80)}${e.detail ? ` (${clip(e.detail, 120)})` : ""}`; }
  } catch { /* not JSON */ }
  msg = msg.split(key).join("[key]").replace(/\+?\d[\d\s().-]{7,}\d/g, "[number]");
  if (code === "40300") return new RecipientBlocked();
  if (status === 401 || status === 403) return new ProviderError("auth", msg);
  if (status === 429) { const s = Number(retryAfter); return new ProviderError("rate_limited", msg, Number.isFinite(s) && s > 0 ? s * 1000 : undefined); }
  if (status >= 500) return new ProviderError("server", msg);
  return new ProviderError("bad_request", msg);
}

const Data = <T extends z.ZodTypeAny>(t: T) => z.object({ data: t }).passthrough();
const Leg = Data(z.object({ call_control_id: z.string().min(1).max(300) }).passthrough());
const Cred = Data(z.object({ id: z.string().min(1).max(200), sip_username: z.string().min(1).max(200) }).passthrough());
const IdOnly = Data(z.object({ id: z.string().min(1).max(200) }).passthrough());
const Order = Data(z.object({ id: z.string().min(1).max(200), status: z.string().catch("pending") }).passthrough());
const Numbers = Data(z.array(z.object({ id: z.string().min(1).max(200), phone_number: z.string() }).passthrough()).max(50));
const Available = Data(z.array(z.object({
  phone_number: z.string(),
  region_information: z.array(z.object({ region_type: z.string().catch(""), region_name: z.string().catch("") }).passthrough()).max(10).catch([]),
  features: z.array(z.object({ name: z.string().catch("") }).passthrough()).max(20).catch([]),
  cost_information: z.object({ monthly_cost: z.union([z.string(), z.number()]).optional() }).passthrough().optional(),
}).passthrough()).max(100).catch([]));
const Message = Data(z.object({ id: z.string().min(1).max(200), parts: z.coerce.number().int().min(1).max(20).catch(1) }).passthrough());

/** Hosts a recording address may point at: Telnyx itself or the S3 bucket its signed links use. Anything else is refused. */
export function recordingHostAllowed(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" || u.username || u.password || u.port) return false;
    const h = u.hostname.toLowerCase();
    return h === "api.telnyx.com" || h.endsWith(".telnyx.com") || h === "s3.amazonaws.com" || /^[a-z0-9.-]+\.s3[.-]([a-z0-9-]+\.)?amazonaws\.com$/.test(h);
  } catch { return false; }
}
/** Largest recording we download. */
export const MAX_RECORDING_BYTES = 50_000_000;

/** The calling and texting adapter: browser calls, recordings, transcripts, numbers and texts. */
export function telnyxAdapter(d: { apiKey: () => Promise<string>; http?: Http; env?: Record<string, string | undefined> }): FullCallingProvider {
  const http: Http = d.http ?? ((url, init) => fetch(url, init));
  const env = d.env ?? process.env;
  const need = (name: string) => { const v = env[name]; if (!v) throw new ProviderError("bad_request", `${name} is not set`); return v; };

  async function call<T = unknown>(o: CallOpts, method: string, path: string, body?: unknown, okStatuses: number[] = []): Promise<T> {
    const key = await d.apiKey();
    let res;
    try {
      res = await http(`${TELNYX_BASE}${path}`, { method, signal: o.signal, body: body === undefined ? undefined : JSON.stringify(body),
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", Accept: "application/json" } });
    } catch (e) {
      if (o.signal.aborted) throw new ProviderError("timeout", "Request cancelled after the time limit");
      throw e instanceof ProviderError ? e : new ProviderError("network", "Could not reach Telnyx");
    }
    const text = await res.text();
    if (okStatuses.includes(res.status)) return {} as T;
    if (res.status < 200 || res.status >= 300) throw failure(res.status, text, res.headers.get("retry-after"), key);
    if (!text) return {} as T;
    try { return JSON.parse(text) as T; } catch { return text as unknown as T; }
  }
  const action = (o: CallOpts, legId: string, name: string, body: Record<string, unknown> = {}, ok: number[] = []) =>
    call(o, "POST", `/calls/${encodeURIComponent(legId)}/actions/${name}`, body, ok).then(() => undefined);
  const parse = <S extends z.ZodTypeAny>(s: S, v: unknown): z.infer<S> => {
    const r = s.safeParse(v);
    if (!r.success) throw new ProviderError("server", "Telnyx sent an answer we couldn't read");
    return r.data;
  };
  async function numberId(o: CallOpts, e164: string): Promise<string | null> {
    const r = parse(Numbers, await call(o, "GET", `/phone_numbers?filter[phone_number]=${encodeURIComponent(e164)}&page[size]=5`));
    return r.data.find((n) => n.phone_number === e164)?.id ?? null;
  }
  const checkNumber = (n: string) => { if (!E164.test(n)) throw new ProviderError("bad_request", "Not a phone number in international format"); return n; };

  return {
    // The generic contract: Telnyx calls run through call control below, so these four aren't offered.
    async startCall() { throw new Unsupported("startCall"); },
    async endCall() { throw new Unsupported("endCall"); },
    async getRecording() { throw new Unsupported("getRecording"); },
    async getTranscript() { throw new Unsupported("getTranscript"); },
    async sendText(p, o) { const r = await this.sendBusinessText!({ ...p, messagingProfileId: null }, o); return { messageId: r.messageId }; },

    async dial(p, o) {
      const to = p.to.startsWith("sip:") ? p.to : checkNumber(p.to);
      const r = parse(Leg, await call(o, "POST", "/calls", {
        connection_id: need("TELNYX_CALL_CONTROL_APP_ID"), to, from: checkNumber(p.from), client_state: encodeState(p.state),
        timeout_secs: p.timeoutSecs ?? 30, command_id: `${p.state.call}:${p.state.leg}:dial`, ...(p.link ? { link_to: p.link } : {}),
      }));
      return { legId: r.data.call_control_id };
    },
    async speak(legId, text, o) {
      await action(o, legId, "speak", { payload: text.slice(0, 3000), payload_type: "text", voice: "female", language: "en-US", command_id: `${legId}:speak` });
    },
    async bridge(legId, other, o) { await action(o, legId, "bridge", { call_control_id: other, command_id: `${legId}:bridge` }); },
    async startRecording(legId, o) {
      await action(o, legId, "record_start", { format: "mp3", channels: "dual", play_beep: false, transcription: true, command_id: `${legId}:record` });
    },
    // A leg that has already ended answers 422; that's the result we wanted.
    async hangup(legId, o) { await action(o, legId, "hangup", { command_id: `${legId}:hangup` }, [404, 410, 422]); },

    async fetchRecording(url, o) {
      if (!recordingHostAllowed(url)) throw new ProviderError("bad_request", "Recording address isn't a Telnyx address");
      let res;
      // A signed link: no key is sent with it.
      try { res = await http(url, { method: "GET", headers: { Accept: "audio/mpeg" }, signal: o.signal }); }
      catch { throw o.signal.aborted ? new ProviderError("timeout", "Recording download timed out") : new ProviderError("network", "Could not download the recording"); }
      if (res.status === 403 || res.status === 404) throw new ProviderError("bad_request", `Recording link answered ${res.status}`);
      if (res.status < 200 || res.status >= 300) throw new ProviderError("server", `Recording download answered ${res.status}`);
      const len = Number(res.headers.get("content-length") ?? 0);
      if (len > MAX_RECORDING_BYTES) throw new ProviderError("bad_request", "Recording is larger than 50 MB");
      const bytes = res.arrayBuffer ? new Uint8Array(await res.arrayBuffer()) : new Uint8Array(Buffer.from(await res.text(), "binary"));
      if (bytes.length > MAX_RECORDING_BYTES || bytes.length === 0) throw new ProviderError("bad_request", "Recording is empty or larger than 50 MB");
      const type = (res.headers.get("content-type") ?? "").toLowerCase();
      return { bytes, contentType: type.includes("wav") ? "audio/wav" : "audio/mpeg" };
    },
    async deleteRecording(id, o) { await call(o, "DELETE", `/recordings/${encodeURIComponent(id)}`, undefined, [404]); },

    async createAgent(name, o) {
      const r = parse(Cred, await call(o, "POST", "/telephony_credentials", { connection_id: need("TELNYX_CREDENTIAL_CONNECTION_ID"), name: clip(name, 60) }));
      return { credentialId: r.data.id, sipUsername: r.data.sip_username };
    },
    async agentToken(id, o) {
      const t = await call<unknown>(o, "POST", `/telephony_credentials/${encodeURIComponent(id)}/token`);
      if (typeof t !== "string" || !/^[A-Za-z0-9._-]{20,4000}$/.test(t.trim())) throw new ProviderError("server", "Telnyx sent no login token");
      return { token: t.trim() };
    },
    async deleteAgent(id, o) { await call(o, "DELETE", `/telephony_credentials/${encodeURIComponent(id)}`, undefined, [404]); },

    async searchNumbers(p, o) {
      const qs = new URLSearchParams({ "filter[country_code]": "US", "filter[limit]": String(Math.min(Math.max(p.limit, 1), 20)) });
      qs.append("filter[features][]", "voice"); qs.append("filter[features][]", "sms");
      if (p.areaCode && /^\d{3}$/.test(p.areaCode)) qs.set("filter[national_destination_code]", p.areaCode);
      if (p.locality) qs.set("filter[locality]", clip(p.locality, 60));
      if (p.region && /^[A-Z]{2}$/.test(p.region)) qs.set("filter[administrative_area]", p.region);
      const r = parse(Available, await call(o, "GET", `/available_phone_numbers?${qs}`));
      return r.data.filter((n) => E164.test(n.phone_number)).map((n) => {
        const region = (t: string) => clip(n.region_information.find((x) => x.region_type === t)?.region_name, 60);
        const monthly = Number(n.cost_information?.monthly_cost);
        return { e164: n.phone_number, locality: region("rate_center") || region("location"), region: region("state"), texting: n.features.some((f) => f.name === "sms"),
          monthlyCents: Number.isFinite(monthly) ? Math.round(monthly * 100) : null };
      });
    },
    async orderNumber(p, o) {
      checkNumber(p.e164);
      // A retried order must never buy twice: if the number is already on the account, that order went through.
      if (await numberId(o, p.e164)) return { orderId: `existing:${p.e164}`, status: "success" };
      const r = parse(Order, await call(o, "POST", "/number_orders", { phone_numbers: [{ phone_number: p.e164 }], connection_id: need("TELNYX_CALL_CONTROL_APP_ID"),
        ...(p.messagingProfileId ? { messaging_profile_id: p.messagingProfileId } : {}) }));
      const s = r.data.status;
      return { orderId: r.data.id, status: s === "success" ? "success" : s === "failure" ? "failure" : "pending" };
    },
    async releaseNumber(e164, o) {
      const id = await numberId(o, checkNumber(e164));
      if (id) await call(o, "DELETE", `/phone_numbers/${encodeURIComponent(id)}`, undefined, [404]);
    },
    async createMessagingProfile(name, o) {
      const base = env.APP_URL?.replace(/\/$/, "");
      const r = parse(IdOnly, await call(o, "POST", "/messaging_profiles", { name: clip(name, 60), whitelisted_destinations: ["US"],
        ...(base?.startsWith("https://") ? { webhook_url: `${base}/api/webhooks/${TELNYX_KEY}`, webhook_api_version: "2" } : {}) }));
      return { profileId: r.data.id };
    },
    async registerBrand(b, o) {
      const r = await call<{ brandId?: unknown }>(o, "POST", "/10dlc/brand", {
        entityType: b.entityType, displayName: b.displayName, companyName: b.legalName, ein: b.ein, einIssuingCountry: "US", phone: b.phone, street: b.street,
        city: b.city, state: b.state, postalCode: b.postalCode, country: b.country, email: b.email, website: b.website, vertical: b.vertical,
      });
      if (typeof r.brandId !== "string" || !r.brandId) throw new ProviderError("server", "Telnyx returned no brand id");
      return { brandId: clip(r.brandId, 100) };
    },
    async registerCampaign(c, o) {
      const samples = Object.fromEntries(c.sampleMessages.slice(0, 5).map((m, i) => [`sample${i + 1}`, m.slice(0, 1024)]));
      const r = await call<{ campaignId?: unknown }>(o, "POST", "/10dlc/campaignBuilder", {
        brandId: c.brandId, usecase: c.useCase, description: c.description, messageFlow: c.messageFlow, ...samples,
        subscriberOptin: true, subscriberOptout: true, subscriberHelp: true, optoutKeywords: "STOP", optoutMessage: c.optOutMessage, helpKeywords: "HELP", helpMessage: c.helpMessage,
        embeddedLink: false, embeddedPhone: false, numberPool: false, ageGated: false, directLending: false, termsAndConditions: true,
      });
      if (typeof r.campaignId !== "string" || !r.campaignId) throw new ProviderError("server", "Telnyx returned no campaign id");
      return { campaignId: clip(r.campaignId, 100) };
    },
    async campaignStatus(id, o) {
      const r = await call<{ campaignStatus?: unknown; failureReasons?: unknown }>(o, "GET", `/10dlc/campaignBuilder/${encodeURIComponent(id)}`);
      const raw = clip(r.campaignStatus, 60);
      const status = raw === "MNO_PROVISIONED" ? "approved" : /REJECTED|FAILED|EXPIRED|DEACTIVATED/.test(raw) ? "rejected" : "pending";
      const reasons = Array.isArray(r.failureReasons) ? r.failureReasons.map((x) => clip(typeof x === "object" && x ? (x as { description?: unknown }).description ?? "" : x, 200)).filter(Boolean) : [];
      return { status, raw, reason: reasons[0] ?? null };
    },
    async assignNumberToCampaign(e164, campaignId, o) {
      await call(o, "POST", "/10dlc/phoneNumberCampaign", { phoneNumber: checkNumber(e164), campaignId });
    },
    async sendBusinessText(p, o) {
      const r = parse(Message, await call(o, "POST", "/messages", { from: checkNumber(p.from), to: checkNumber(p.to), text: p.body.slice(0, 1600),
        ...(p.messagingProfileId ? { messaging_profile_id: p.messagingProfileId } : {}) }));
      return { messageId: r.data.id, segments: r.data.parts };
    },
  };
}

// ---------- Webhooks ----------

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/** Ed25519 over "<timestamp>|<raw body>" with the account's public key (base64). Refused when older than 5 minutes. */
export function verifyTelnyx(raw: string, headers: Headers, publicKey: string, now = Date.now()): boolean {
  const sig = headers.get("telnyx-signature-ed25519") ?? "";
  const ts = headers.get("telnyx-timestamp") ?? "";
  if (!/^\d{9,11}$/.test(ts) || !sig || sig.length > 200) return false;
  if (Math.abs(now / 1000 - Number(ts)) > TOLERANCE_SEC) return false;
  try {
    const raw32 = Buffer.from(publicKey.trim(), "base64");
    if (raw32.length !== 32) return false;
    const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw32]), format: "der", type: "spki" });
    return edVerify(null, Buffer.from(`${ts}|${raw}`, "utf8"), key, Buffer.from(sig, "base64"));
  } catch { return false; }
}

const KIND: Record<string, WebhookKind> = {
  "call.initiated": "call.initiated", "call.answered": "call.answered", "call.hangup": "call.hangup", "call.speak.ended": "call.speak_ended",
  "call.recording.saved": "call.recording_saved", "call.recording.transcription.saved": "call.transcribed",
  "message.received": "text.received", "message.finalized": "text.finalized",
};
const Envelope = z.object({ data: z.object({ event_type: z.string().max(80), id: z.string().min(1).max(200), occurred_at: z.string().max(40).catch(""),
  payload: z.record(z.string(), z.unknown()).catch({}) }).passthrough() }).passthrough();
const phoneOf = (v: unknown) => { const s = typeof v === "string" ? v : typeof v === "object" && v ? (v as { phone_number?: unknown }).phone_number : null; return typeof s === "string" && E164.test(s) ? s : undefined; };
const urlOf = (v: unknown) => { const u = typeof v === "object" && v ? (v as { mp3?: unknown; wav?: unknown }) : {}; const s = typeof u.mp3 === "string" ? u.mp3 : typeof u.wav === "string" ? u.wav : undefined; return s && s.length <= 2000 ? s : undefined; };

/** Turns a verified webhook body into our normalised events. */
export function parseTelnyx(raw: string): NormalizedWebhook[] {
  const e = Envelope.parse(JSON.parse(raw)).data;
  const kind = KIND[e.event_type] ?? "other";
  const p = e.payload;
  const legId = clip(p.call_control_id ?? p.call_leg_id ?? "", 300) || undefined;
  const at = !Number.isNaN(Date.parse(e.occurred_at)) ? new Date(e.occurred_at).toISOString() : new Date().toISOString();
  const toList = Array.isArray(p.to) ? p.to : [p.to];
  const detail: NormalizedWebhook["detail"] = {
    legId, state: decodeState(p.client_state), channel: kind.startsWith("text.") ? "sms" : "call",
    hangupCause: p.hangup_cause ? clip(p.hangup_cause, 60) : undefined,
    startedAt: typeof p.start_time === "string" && !Number.isNaN(Date.parse(p.start_time)) ? new Date(p.start_time).toISOString() : undefined,
    recordingId: p.recording_id ? clip(p.recording_id, 200) : undefined, recordingUrl: urlOf(p.recording_urls),
    transcript: typeof p.transcription_text === "string" ? p.transcription_text.slice(0, 200_000) : undefined,
    from: phoneOf(p.from), to: phoneOf(toList[0]), text: typeof p.text === "string" ? p.text.slice(0, 2000) : undefined,
    status: kind === "text.finalized" ? clip((toList[0] as { status?: unknown })?.status, 40) : p.status ? clip(p.status, 40) : undefined,
    direction: p.direction === "incoming" || p.direction === "inbound" ? "inbound" : "outbound",
  };
  // Messages are keyed by Telnyx's message id; calls by the leg.
  const externalId = kind.startsWith("text.") ? clip(p.id ?? e.id, 200) : legId ?? clip(e.id, 200);
  return [{ eventId: clip(e.id, 200), kind, externalId, at, detail }];
}

/** How calling webhooks are verified (Ed25519 signature with a timestamp) and read. */
export const telnyxWebhook: WebhookSpec = { verify: (raw, headers, secret) => verifyTelnyx(raw, headers, secret), parse: parseTelnyx };

const Balance = Data(z.object({ balance: z.union([z.string(), z.number()]).optional(), currency: z.string().max(5).optional() }).passthrough());
/** Key check for the console: GET /balance (free; it only reads the account balance). Throws "auth" on a refused key. */
export async function telnyxCheckKey(secret: string, signal: AbortSignal, http: Http = (url, init) => fetch(url, init)): Promise<string> {
  let res;
  try { res = await http(`${TELNYX_BASE}/balance`, { method: "GET", signal, headers: { Authorization: `Bearer ${secret}`, Accept: "application/json" } }); }
  catch { if (signal.aborted) throw new ProviderError("timeout", "Telnyx took too long to answer"); throw new ProviderError("network", "Could not reach Telnyx"); }
  const text = await res.text();
  if (res.status < 200 || res.status >= 300) throw failure(res.status, text, res.headers.get("retry-after"), secret);
  const b = Balance.safeParse((() => { try { return JSON.parse(text); } catch { return null; } })());
  if (!b.success) return "Key works";
  const amount = Number(b.data.data.balance), cur = b.data.data.currency ?? "USD";
  if (!Number.isFinite(amount)) return "Key works";
  return cur === "USD" ? `Key works · balance $${amount.toFixed(2)}` : `Key works · balance ${amount.toFixed(2)} ${cur}`;
}
