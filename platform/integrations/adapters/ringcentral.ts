/**
 * RingCentral, for businesses that already use it (developers.ringcentral.com/guide, read 2026-12-04). Each rep signs
 * in with their own RingCentral user (OAuth auth code + PKCE), so every call below runs with that rep's access token.
 *  - startCall      → POST /restapi/v1.0/account/~/extension/~/ring-out   (RingOut: rings the rep's own RingCentral number first,
 *                     i.e. their desk phone and app, then connects the lead). App scope RingOut.
 *  - endCall        → DELETE …/ring-out/{id}   (only cancels before the lead answers; RingCentral has no hang-up for RingOut)
 *  - getRecording   → call log (view=Detailed) for the telephony session → recording id; audio streamed server-side by streamRecording
 *  - getTranscript  → RingSense (AI Conversation Expert) insights for the session. Only when the business has that licence;
 *                     RingCentral's older speech-to-text API is deprecated, so without RingSense there is no transcript.
 *  - sendText       → not offered here (texting needs SMS registration; out of scope for this adapter)
 *  - webhooks       → POST /restapi/v1.0/subscription (telephony sessions of the rep's own extension, scope CallControl).
 *                     RingCentral validates the address once (Validation-Token header echoed back) and then sends our
 *                     verification token in a Verification-Token header with every event. There is no body signature.
 * Access tokens last an hour, refresh tokens 7 days and are single use. Rate limits are per user and app
 * (Heavy 10/min for RingOut, Light 50/min). Everything RingCentral returns is validated and trimmed here.
 */
import "server-only";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { ProviderError } from "../errors";
import { Unsupported, type CallingProvider, type CallOpts } from "../ports";
import type { Http } from "./apollo";

/** RingCentral's API address (production; the sandbox was retired). */
export const RC_SERVER = "https://platform.ringcentral.com";
/** The provider key for RingCentral. */
export const RC_KEY = "RingCentral";
/** Env var holding the RingCentral OAuth client id. */
export const RC_CLIENT_ID_ENV = "RINGCENTRAL_CLIENT_ID";
/** App scopes the features need. RingCentral grants what the app was registered with; the callback checks it. */
export const RC_SCOPES = ["RingOut", "CallControl", "ReadCallLog", "ReadCallRecording", "ReadAccounts", "SubscriptionWebhook"] as const;
/** The rep's own telephony sessions. */
export const RC_EVENT_FILTER = "/restapi/v1.0/account/~/extension/~/telephony/sessions";
/** Asked-for webhook lifetime (a year). RingCentral may grant less; we store what it grants and renew a week ahead. */
export const RC_SUBSCRIPTION_SECONDS = 31_536_000;

// ---------- Validation of what comes back ----------
const clean = (max: number) => z.string().transform((s) => s.replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, max));
const opt = (max: number) => clean(max).nullish().catch(null);
const idStr = z.union([z.string(), z.number()]).transform((v) => String(v).slice(0, 100));
const E164 = /^\+[1-9]\d{7,14}$/;
/** Normalises a RingCentral number ("13445554444", "+1 (344) 555-4444") to E.164, or null for extensions and junk. */
export function toE164(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const digits = raw.replace(/[^\d+]/g, "");
  const v = digits.startsWith("+") ? digits : digits.length === 10 ? `+1${digits}` : digits.length >= 11 ? `+${digits}` : "";
  return E164.test(v) ? v : null;
}

const TokenResp = z.object({
  access_token: z.string().min(10).max(4000), refresh_token: z.string().min(10).max(4000).optional(), expires_in: z.coerce.number().int().positive().max(86400 * 2),
  refresh_token_expires_in: z.coerce.number().int().positive().max(86400 * 400).optional(), scope: z.string().max(2000).default(""), owner_id: idStr.optional(),
}).passthrough();
const Extension = z.object({ id: idStr, extensionNumber: opt(20), name: opt(120), account: z.object({ id: idStr }).passthrough().nullish().catch(null) }).passthrough();
const PhoneNumbers = z.object({ records: z.array(z.object({ phoneNumber: opt(32), usageType: opt(40), features: z.array(z.string().max(40)).max(20).nullish().catch(null) }).passthrough()).max(200).default([]) }).passthrough();
const RingOut = z.object({ id: idStr, status: z.object({ callStatus: opt(40) }).passthrough().nullish().catch(null) }).passthrough();
const Subscription = z.object({ id: clean(100).pipe(z.string().min(1)), expirationTime: z.string().max(40).nullish().catch(null), expiresIn: z.coerce.number().nullish().catch(null),
  status: opt(40) }).passthrough();
const Party = z.object({ phoneNumber: opt(40), name: opt(120), extensionId: idStr.nullish().catch(null) }).passthrough();
const CallLogRecord = z.object({
  id: idStr, telephonySessionId: opt(200), sessionId: opt(100), startTime: opt(40), duration: z.coerce.number().int().nonnegative().max(86400).nullish().catch(null),
  direction: opt(20), result: opt(60), from: Party.nullish().catch(null), to: Party.nullish().catch(null),
  recording: z.object({ id: idStr, contentUri: opt(600), type: opt(30) }).passthrough().nullish().catch(null),
}).passthrough();
const CallLog = z.object({ records: z.array(z.unknown()).max(500).default([]) }).passthrough();
const Insights = z.object({
  records: z.array(z.object({ insights: z.object({
    Transcript: z.array(z.object({ text: clean(2000), speakerId: opt(200), start: z.number().nullish() }).passthrough()).max(5000).nullish().catch(null),
    Summary: z.array(z.object({ value: clean(4000) }).passthrough()).max(50).nullish().catch(null),
    NextSteps: z.array(z.object({ value: clean(1000) }).passthrough()).max(50).nullish().catch(null),
  }).passthrough().nullish().catch(null), speakerInfo: z.array(z.object({ speakerId: opt(200), name: opt(120), extensionId: idStr.nullish().catch(null) }).passthrough()).max(20).nullish().catch(null) }).passthrough()).max(20).default([]),
}).passthrough();

const each = <T>(schema: z.ZodType<T>, rows: unknown[]) => rows.flatMap((r) => { const p = schema.safeParse(r); return p.success ? [p.data] : []; });

/** One call from the call log. */
export type CallLogEntry = { id: string; telephonySessionId: string | null; startedAt: string | null; durationSec: number; direction: "inbound" | "outbound" | null;
  result: string | null; fromNumber: string | null; toNumber: string | null; recording: { id: string; contentUri: string | null } | null };
/** A call's transcript, summary and next steps. */
export type Insight = { transcript: string; summary: string | null; nextSteps: string[] };

// ---------- HTTP ----------
type Client = { clientId: string; clientSecret: string };
/** What the RingCentral adapters need: fetch, the OAuth client and the server URL. */
export type RcDeps = { http: Http; client: () => Promise<Client>; server?: string };

function failure(status: number, body: string, retryAfter: string | null): ProviderError {
  let code = "";
  try { const j = JSON.parse(body) as { errorCode?: string; error?: string; errors?: { errorCode?: string }[] }; code = String(j.errorCode ?? j.error ?? j.errors?.[0]?.errorCode ?? "").slice(0, 40); } catch { /* not JSON */ }
  if (status === 401) return new ProviderError("auth", `RingCentral refused the sign-in ${code}`.trim());
  if (status === 400 && code === "invalid_grant") return new ProviderError("auth", "RingCentral refused the sign-in invalid_grant");
  if (status === 429) return new ProviderError("rate_limited", "RingCentral asked us to slow down", (Number(retryAfter) || 30) * 1000);
  if (status >= 500) return new ProviderError("server", `RingCentral error ${status}`);
  return new ProviderError("bad_request", `RingCentral said ${status} ${code}`.trim());
}

async function send(d: RcDeps, method: string, path: string, o: { token?: string; basic?: Client; form?: Record<string, string>; json?: unknown; signal: AbortSignal; base?: string }) {
  const headers: Record<string, string> = { accept: "application/json" };
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  if (o.basic) headers.authorization = `Basic ${Buffer.from(`${o.basic.clientId}:${o.basic.clientSecret}`).toString("base64")}`;
  let body: string | undefined;
  if (o.form) { headers["content-type"] = "application/x-www-form-urlencoded"; body = new URLSearchParams(o.form).toString(); }
  if (o.json !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(o.json); }
  let res;
  try { res = await d.http(`${o.base ?? d.server ?? RC_SERVER}${path}`, { method, headers, body, signal: o.signal }); }
  catch (e) { if (o.signal.aborted) throw new ProviderError("timeout", "RingCentral didn't answer in time"); throw new ProviderError("network", (e as Error).message.slice(0, 120)); }
  const text = await res.text();
  if (res.status >= 400) throw failure(res.status, text, res.headers.get("retry-after"));
  if (!text) return {};
  try { return JSON.parse(text) as unknown; } catch { throw new ProviderError("server", "RingCentral sent something we couldn't read"); }
}

const need = (o: CallOpts) => { if (!o.token) throw new ProviderError("auth", "Connect your RingCentral first"); return o.token; };

// ---------- OAuth ----------
function tokens(t: z.infer<typeof TokenResp>) {
  return { accessToken: t.access_token, refreshToken: t.refresh_token, expiresAt: new Date(Date.now() + t.expires_in * 1000),
    refreshExpiresAt: t.refresh_token_expires_in ? new Date(Date.now() + t.refresh_token_expires_in * 1000) : undefined, scopes: t.scope.split(/\s+/).filter(Boolean) };
}

/** RingCentral sign-in for a rep's own line (PKCE): the consent URL, code exchange and token refresh. */
export function ringcentralOAuth(d: RcDeps, clientId: () => string) {
  return {
    requiredScopes: [...RC_SCOPES],
    authorizeUrl(p: { state: string; codeChallenge: string; redirectUri: string }) {
      const u = new URL(`${d.server ?? RC_SERVER}/restapi/oauth/authorize`);
      u.search = new URLSearchParams({ response_type: "code", client_id: clientId(), redirect_uri: p.redirectUri, state: p.state, code_challenge: p.codeChallenge, code_challenge_method: "S256" }).toString();
      return u.toString();
    },
    async exchange(p: { code: string; verifier: string; redirectUri: string }, signal: AbortSignal) {
      const c = await d.client();
      const t = TokenResp.parse(await send(d, "POST", "/restapi/oauth/token", { basic: c, signal, form: { grant_type: "authorization_code", code: p.code, redirect_uri: p.redirectUri, code_verifier: p.verifier } }));
      const ext = Extension.parse(await send(d, "GET", "/restapi/v1.0/account/~/extension/~", { token: t.access_token, signal }));
      const label = [ext.name, ext.extensionNumber ? `ext. ${ext.extensionNumber}` : null].filter(Boolean).join(", ") || "RingCentral user";
      return { ...tokens(t), accountLabel: label.slice(0, 120), externalUserId: ext.id, externalAccountId: ext.account?.id ?? undefined };
    },
    async refresh(refreshToken: string, signal: AbortSignal) {
      const c = await d.client();
      return tokens(TokenResp.parse(await send(d, "POST", "/restapi/oauth/token", { basic: c, signal, form: { grant_type: "refresh_token", refresh_token: refreshToken } })));
    },
    /** Ends the whole RingCentral session for this sign-in (all its tokens). */
    async revoke(token: string, signal: AbortSignal) {
      await send(d, "POST", "/restapi/oauth/revoke", { basic: await d.client(), signal, form: { token } });
    },
  };
}

// ---------- Calls ----------
/** Our id for a RingOut we placed, so it is never confused with a telephony session id. */
export const ringOutId = (id: string) => `ro:${id}`;

/** The RingCentral calling adapter: click-to-call (RingOut), call log, recordings and insights. */
export function ringcentralCalling(d: RcDeps): CallingProvider & {
  streamRecording(recordingId: string, o: CallOpts): Promise<{ body: ArrayBuffer; contentType: string } | null>;
  callLog(telephonySessionId: string, o: CallOpts): Promise<CallLogEntry[]>;
  insights(telephonySessionId: string, o: CallOpts): Promise<Insight | null>;
  ringNumbers(o: CallOpts): Promise<string[]>;
} {
  return {
    /** Rings `from` (the rep's own RingCentral number: their phone and app) and then the lead. No "press 1" prompt. */
    async startCall(p, o) {
      const to = toE164(p.to), from = toE164(p.from);
      if (!to) throw new ProviderError("bad_request", "That number can't be dialled");
      const body: Record<string, unknown> = { to: { phoneNumber: to }, playPrompt: false };
      if (from) body.from = { phoneNumber: from };
      const r = RingOut.parse(await send(d, "POST", "/restapi/v1.0/account/~/extension/~/ring-out", { token: need(o), json: body, signal: o.signal }));
      return { callId: ringOutId(r.id) };
    },
    async endCall(callId, o) {
      const id = callId.startsWith("ro:") ? callId.slice(3) : null;
      if (!id) throw new Unsupported("endCall");
      try { await send(d, "DELETE", `/restapi/v1.0/account/~/extension/~/ring-out/${encodeURIComponent(id)}`, { token: need(o), signal: o.signal }); }
      catch (e) { if (!(e instanceof ProviderError && e.kind === "bad_request")) throw e; } // already connected or gone
    },
    async getRecording(telephonySessionId, o) {
      const rec = (await this.callLog(telephonySessionId, o)).find((r) => r.recording)?.recording;
      // Not a link a browser may follow: the audio needs the rep's token, so it is streamed by our server (streamRecording).
      return rec ? { url: `ringcentral-recording:${rec.id}`, expiresAt: new Date(Date.now() + 3600_000).toISOString() } : null;
    },
    async getTranscript(telephonySessionId, o) {
      const i = await this.insights(telephonySessionId, o);
      return i?.transcript ? { text: i.transcript } : null;
    },
    async sendText() { throw new Unsupported("sendText"); },

    async streamRecording(recordingId, o) {
      if (!/^\d{1,30}$/.test(recordingId)) throw new ProviderError("bad_request", "Unknown recording");
      const res = await d.http(`https://media.ringcentral.com/restapi/v1.0/account/~/recording/${recordingId}/content`, { method: "GET", headers: { authorization: `Bearer ${need(o)}` }, signal: o.signal })
        .catch((e: Error) => { throw new ProviderError(o.signal.aborted ? "timeout" : "network", e.message.slice(0, 120)); });
      if (res.status === 404) return null;
      const r = res as typeof res & { arrayBuffer?: () => Promise<ArrayBuffer> };
      if (res.status >= 400) throw failure(res.status, await res.text(), res.headers.get("retry-after"));
      const contentType = (res.headers.get("content-type") ?? "audio/mpeg").split(";")[0];
      if (!/^audio\/[a-z0-9.+-]+$/i.test(contentType)) throw new ProviderError("server", "RingCentral sent something that isn't audio");
      const body = r.arrayBuffer ? await r.arrayBuffer() : new TextEncoder().encode(await res.text()).buffer as ArrayBuffer;
      return { body, contentType };
    },

    /** Call log entries for one telephony session (a transferred call can have several legs and recordings). */
    async callLog(telephonySessionId, o) {
      const q = new URLSearchParams({ telephonySessionId, view: "Detailed", perPage: "20" });
      const raw = CallLog.parse(await send(d, "GET", `/restapi/v1.0/account/~/extension/~/call-log?${q}`, { token: need(o), signal: o.signal }));
      return each(CallLogRecord, raw.records).map((r) => ({
        id: r.id, telephonySessionId: r.telephonySessionId ?? null, startedAt: r.startTime ?? null, durationSec: r.duration ?? 0,
        direction: r.direction === "Inbound" ? "inbound" : r.direction === "Outbound" ? "outbound" : null, result: r.result ?? null,
        fromNumber: toE164(r.from?.phoneNumber), toNumber: toE164(r.to?.phoneNumber),
        recording: r.recording ? { id: r.recording.id, contentUri: r.recording.contentUri ?? null } : null,
      }));
    },

    /** RingSense transcript, summary and next steps. null when the business has no RingSense licence or nothing was recorded. */
    async insights(telephonySessionId, o) {
      let raw;
      try { raw = Insights.parse(await send(d, "GET", `/ai/ringsense/v1/public/accounts/~/domains/pbx/sessions/${encodeURIComponent(telephonySessionId)}/insights`, { token: need(o), signal: o.signal })); }
      catch (e) { if (e instanceof ProviderError && e.kind === "bad_request") return null; throw e; }
      const rec = raw.records.find((r) => r.insights?.Transcript?.length);
      if (!rec?.insights) return null;
      const names = new Map((rec.speakerInfo ?? []).map((s) => [s.speakerId ?? "", s.extensionId ? "Rep" : "Lead"]));
      const transcript = (rec.insights.Transcript ?? []).map((t) => `${names.get(t.speakerId ?? "") ?? "Speaker"}: ${t.text}`).join("\n").slice(0, 100_000);
      return { transcript, summary: rec.insights.Summary?.map((s) => s.value).join(" ").slice(0, 4000) || null, nextSteps: (rec.insights.NextSteps ?? []).map((s) => s.value).slice(0, 20) };
    },

    /** The rep's own numbers that can ring them (direct numbers first), for "ring me on". */
    async ringNumbers(o) {
      const raw = PhoneNumbers.parse(await send(d, "GET", "/restapi/v1.0/account/~/extension/~/phone-number?perPage=100", { token: need(o), signal: o.signal }));
      const direct = raw.records.filter((r) => r.usageType === "DirectNumber").map((r) => toE164(r.phoneNumber));
      const other = raw.records.filter((r) => r.usageType !== "DirectNumber" && r.usageType !== "CompanyFaxNumber" && r.usageType !== "MainCompanyNumber").map((r) => toE164(r.phoneNumber));
      return [...new Set([...direct, ...other].filter((n): n is string => !!n))].slice(0, 10);
    },
  };
}

// ---------- Webhook subscriptions ----------
/** Creates, renews and removes RingCentral webhook subscriptions. */
export function ringcentralSubscriptions(d: RcDeps) {
  const parse = (x: unknown) => { const s = Subscription.parse(x); const exp = s.expirationTime ? new Date(s.expirationTime) : new Date(Date.now() + (s.expiresIn ?? 0) * 1000);
    return { id: s.id, expiresAt: isNaN(+exp) ? new Date(Date.now() + 86400_000) : exp }; };
  return {
    async create(p: { address: string; verificationToken: string }, o: CallOpts) {
      if (!/^https:\/\//.test(p.address)) throw new ProviderError("bad_request", "RingCentral only sends webhooks to an https address");
      return parse(await send(d, "POST", "/restapi/v1.0/subscription", { token: need(o), signal: o.signal, json: {
        eventFilters: [RC_EVENT_FILTER], expiresIn: RC_SUBSCRIPTION_SECONDS,
        deliveryMode: { transportType: "WebHook", address: p.address, verificationToken: p.verificationToken } } }));
    },
    async renew(id: string, o: CallOpts) {
      return parse(await send(d, "POST", `/restapi/v1.0/subscription/${encodeURIComponent(id)}/renew`, { token: need(o), signal: o.signal }));
    },
    async remove(id: string, o: CallOpts) {
      try { await send(d, "DELETE", `/restapi/v1.0/subscription/${encodeURIComponent(id)}`, { token: need(o), signal: o.signal }); }
      catch (e) { if (!(e instanceof ProviderError && e.kind === "bad_request")) throw e; }
    },
  };
}

// ---------- Webhook events ----------
/** RingCentral's address check on subscription create/renew: echo its Validation-Token back in the same header. */
export function rcHandshake(headers: Headers): Record<string, string> | null {
  const v = headers.get("validation-token");
  return v && /^[\w.~+/=-]{1,200}$/.test(v) ? { "Validation-Token": v } : null;
}

/** Each event carries the verification token we chose when subscribing. Compared in constant time. */
export function rcVerify(_raw: string, headers: Headers, secret: string): boolean {
  const got = Buffer.from(headers.get("verification-token") ?? "");
  const want = Buffer.from(secret);
  return got.length === want.length && want.length > 0 && timingSafeEqual(got, want);
}

const SessionParty = z.object({
  extensionId: idStr.nullish().catch(null), direction: opt(20), missedCall: z.boolean().nullish().catch(null),
  from: Party.nullish().catch(null), to: Party.nullish().catch(null), status: z.object({ code: opt(40), reason: opt(60) }).passthrough().nullish().catch(null),
}).passthrough();
const SessionEvent = z.object({
  uuid: idStr, event: clean(300), timestamp: opt(40), subscriptionId: opt(100), ownerId: idStr.nullish().catch(null),
  body: z.object({ telephonySessionId: clean(200).pipe(z.string().min(1)), sequence: z.coerce.number().nullish().catch(null), eventTime: opt(40),
    origin: z.object({ type: opt(40) }).passthrough().nullish().catch(null), parties: z.array(SessionParty).max(20).default([]) }).passthrough(),
}).passthrough();

/** A call as RingCentral reported it for one rep, in our terms. `otherNumber` is the lead's side, never the rep's. */
export type RcCallEvent = { eventId: string; telephonySessionId: string; at: string; stage: "ringing" | "answered" | "ended" | "other";
  direction: "inbound" | "outbound" | null; viaRingOut: boolean; otherNumber: string | null; missed: boolean; reason: string | null };

const STAGE: Record<string, RcCallEvent["stage"]> = { Setup: "ringing", Proceeding: "ringing", Answered: "answered", Disconnected: "ended", Gone: "ended", VoiceMail: "ended" };

/**
 * Reads one telephony-session event for the rep whose extension id is `extensionId`. Their own party says how the call
 * stands for them; the lead's number is the other side's. Throws on a body that isn't a telephony event.
 */
export function parseRcEvent(raw: string, extensionId: string | null, ownNumbers: string[] = []): RcCallEvent {
  const e = SessionEvent.parse(JSON.parse(raw));
  if (!/\/telephony\/sessions/.test(e.event)) throw new Error("Not a telephony event");
  const parties = e.body.parties;
  const mine = parties.find((p) => extensionId && p.extensionId === extensionId) ?? parties[0];
  const viaRingOut = e.body.origin?.type === "RingOut";
  const own = new Set(ownNumbers);
  const isOwn = (n: z.infer<typeof Party> | null | undefined) => !n || !!(extensionId && n.extensionId === extensionId) || own.has(toE164(n.phoneNumber) ?? "");
  // A RingOut rings the rep first (their leg reads "Inbound"), so the call is outbound whatever that leg says.
  const direction = viaRingOut ? "outbound" : mine?.direction === "Outbound" ? "outbound" : mine?.direction === "Inbound" ? "inbound" : null;
  const candidates = [mine?.to, mine?.from, ...parties.flatMap((p) => [p.to, p.from])].filter((n) => !isOwn(n));
  const otherNumber = candidates.map((n) => toE164(n?.phoneNumber)).find((n): n is string => !!n) ?? null;
  return {
    eventId: e.uuid, telephonySessionId: e.body.telephonySessionId, at: e.body.eventTime ?? e.timestamp ?? new Date().toISOString(),
    stage: STAGE[mine?.status?.code ?? ""] ?? "other", direction, viaRingOut, otherNumber, missed: !!mine?.missedCall, reason: mine?.status?.reason ?? null,
  };
}
