/**
 * Resend, for platform email only (docs read 2026-12-04 at resend.com/docs):
 *  - send → POST https://api.resend.com/emails, `Authorization: Bearer <key>`, body {from, to, subject, html, text,
 *    reply_to, tags[{name, value}]}; answers {id}. `Idempotency-Key` (≤256 chars, kept 24 h) stops a retry sending twice.
 *    Default limit 2 requests a second per team.
 *  - webhooks are signed by Svix: headers svix-id, svix-timestamp, svix-signature ("v1,<base64>" values, space
 *    separated); the signed content is "<id>.<timestamp>.<raw body>", HMAC-SHA256 with the base64 secret after "whsec_".
 *    Retries keep the same svix-id, so it is the event's claim key.
 *  - email events: sent, delivered, delivery_delayed, bounced (bounce.type Permanent/Temporary, subType), complained,
 *    failed, suppressed, opened, clicked, scheduled, received. data has email_id, to[], tags {name: value}.
 *
 * This adapter offers no contract (no outreach, data or calling port), so routing can never pick it for sales work.
 * Everything Resend sends back is untrusted: validated, trimmed and reduced to what the delivery log needs. Full
 * addresses never leave this file; only the recipient's domain does.
 */
import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { ProviderError } from "../errors";
import type { WebhookSpec } from "../catalog";
import type { Http } from "./apollo";

/** Adapter key for platform email. */
export const RESEND_KEY = "Resend";
/** The platform email provider's API base URL. */
export const RESEND_BASE = "https://api.resend.com";
/** Every email we send carries this tag, so events for anything else on the same Resend team are ignored. */
export const APP_TAG = { name: "app", value: "proveandlaunch" } as const;
/** How old (in seconds) a signed webhook may be before it is refused as a replay. */
export const TOLERANCE_SEC = 300;

/** One platform email as the adapter sends it. */
export type OutgoingMail = { from: string; replyTo?: string | null; to: string; subject: string; html: string; text: string; template: string; idempotencyKey: string };
/** Sends one platform email and returns the provider's id. */
export type PlatformMailer = { send(m: OutgoingMail, signal: AbortSignal): Promise<{ id: string }> };

const clip = (s: string, n: number) => s.replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, n);
const tagValue = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 256);

function failure(status: number, body: string, retryAfter: string | null): ProviderError {
  let name = "", msg = `Resend answered ${status}`;
  try {
    const j = JSON.parse(body) as { name?: unknown; message?: unknown };
    if (typeof j?.name === "string") name = clip(j.name, 60);
    if (typeof j?.message === "string") msg = `${msg}: ${clip(j.message, 160).replace(/[^\s@]+@[^\s@]+/g, "[email]")}`;
  } catch { /* not JSON */ }
  const wait = retryAfter && /^\d{1,4}$/.test(retryAfter) ? Number(retryAfter) * 1000 : undefined;
  if (status === 401 || status === 403) return new ProviderError("auth", msg);
  if (status === 429) return new ProviderError("rate_limited", msg, wait ?? 1000);
  // Another request with the same key is still running: safe to try again shortly.
  if (status === 409 && name === "concurrent_idempotent_requests") return new ProviderError("rate_limited", msg, 1000);
  if (status >= 500) return new ProviderError("server", msg);
  return new ProviderError("bad_request", msg);
}

const Sent = z.object({ id: z.string().min(1).max(200) }).passthrough();

/** The platform email adapter. Sends with an idempotency key; the key is read on the server per call. */
export function resendMailer(d: { apiKey: () => Promise<string>; http?: Http }): PlatformMailer {
  const http: Http = d.http ?? ((url, init) => fetch(url, init));
  return {
    async send(m, signal) {
      if (!m.idempotencyKey || m.idempotencyKey.length > 256) throw new ProviderError("bad_request", "An idempotency key is 1 to 256 characters");
      const key = await d.apiKey();
      const body = JSON.stringify({
        from: m.from, to: [m.to], subject: m.subject, html: m.html, text: m.text, ...(m.replyTo ? { reply_to: m.replyTo } : {}),
        tags: [APP_TAG, { name: "category", value: tagValue(m.template) }],
      });
      const res = await http(`${RESEND_BASE}/emails`, {
        method: "POST", signal, body,
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "idempotency-key": m.idempotencyKey, "user-agent": "proveandlaunch" },
      });
      const text = await res.text();
      if (res.status < 200 || res.status >= 300) throw failure(res.status, text, res.headers.get("retry-after"));
      const parsed = Sent.safeParse((() => { try { return JSON.parse(text); } catch { return null; } })());
      if (!parsed.success) throw new ProviderError("server", "Resend's answer had no email id");
      return { id: clip(parsed.data.id, 200) };
    },
  };
}

// ---------- Webhooks ----------

/** Svix signature check, constant time, with a five-minute window either way so an old request can't be replayed. */
export function verifyResend(raw: string, headers: Headers, secret: string, nowMs = Date.now()): boolean {
  const id = headers.get("svix-id"), ts = headers.get("svix-timestamp"), sigs = headers.get("svix-signature");
  if (!id || !ts || !sigs || id.length > 200 || !/^\d{9,11}$/.test(ts)) return false;
  if (Math.abs(nowMs / 1000 - Number(ts)) > TOLERANCE_SEC) return false;
  const b64 = secret.startsWith("whsec_") ? secret.slice(6) : secret;
  const key = Buffer.from(b64, "base64");
  if (key.length < 16) return false;
  const want = createHmac("sha256", key).update(`${id}.${ts}.${raw}`, "utf8").digest();
  for (const part of sigs.split(" ").slice(0, 10)) {
    const [v, sig] = part.split(",", 2);
    if (v !== "v1" || !sig) continue;
    const got = Buffer.from(sig, "base64");
    if (got.length === want.length && timingSafeEqual(got, want)) return true;
  }
  return false;
}

/** A delivery event type in our terms. */
export type MailEventType = "sent" | "delivered" | "delivery_delayed" | "bounced" | "complained" | "failed" | "suppressed" | "opened" | "clicked" | "other";
/** A delivery event in our terms. No address: only the recipient's domain. */
export type MailEvent = {
  eventId: string; type: MailEventType; emailId: string; at: string; ours: boolean; template: string | null;
  bounceType: string | null; bounceSubType: string | null; recipientDomain: string | null;
};

const TYPES = new Set<MailEventType>(["sent", "delivered", "delivery_delayed", "bounced", "complained", "failed", "suppressed", "opened", "clicked"]);
const Payload = z.object({
  type: z.string().max(60),
  created_at: z.string().max(60).optional(),
  data: z.object({
    email_id: z.string().max(200).optional(),
    to: z.array(z.string().max(320)).max(50).optional(),
    created_at: z.string().max(60).optional(),
    tags: z.union([z.record(z.string(), z.unknown()), z.array(z.object({ name: z.string(), value: z.unknown() }).passthrough())]).optional(),
    bounce: z.object({ type: z.string().max(40).optional(), subType: z.string().max(60).optional() }).passthrough().optional(),
  }).passthrough(),
}).passthrough();

function tagsOf(t: z.infer<typeof Payload>["data"]["tags"]): Record<string, string> {
  if (!t) return {};
  const pairs = Array.isArray(t) ? t.map((x) => [x.name, x.value] as const) : Object.entries(t);
  return Object.fromEntries(pairs.filter(([, v]) => typeof v === "string").map(([k, v]) => [clip(k, 60), clip(v as string, 60)]));
}

/** Reads one Resend webhook. The event id is the svix-id header. Throws on a body that isn't a Resend event. */
export function parseResend(raw: string, headers: Headers): MailEvent[] {
  const p = Payload.parse(JSON.parse(raw));
  const id = clip(headers.get("svix-id") ?? "", 200);
  if (!id) throw new Error("No event id");
  const kind = p.type.startsWith("email.") ? p.type.slice(6) : "";
  const tags = tagsOf(p.data.tags);
  const to = p.data.to?.[0] ?? "";
  const domain = to.includes("@") ? clip(to.split("@").pop()!.toLowerCase(), 120) : null;
  const at = p.created_at ?? p.data.created_at ?? new Date().toISOString();
  return [{
    eventId: id, type: TYPES.has(kind as MailEventType) ? (kind as MailEventType) : "other", emailId: clip(p.data.email_id ?? "", 200),
    at: Number.isNaN(Date.parse(at)) ? new Date().toISOString() : new Date(at).toISOString(), ours: tags[APP_TAG.name] === APP_TAG.value,
    template: tags.category ? clip(tags.category, 40) : null, bounceType: p.data.bounce?.type ? clip(p.data.bounce.type, 40) : null,
    bounceSubType: p.data.bounce?.subType ? clip(p.data.bounce.subType, 60) : null, recipientDomain: domain,
  }];
}

/**
 * Resend's webhooks go to the platform mail handler (mail.ts), not the lead pipeline. parse() returns nothing so
 * the shared receiver never treats a delivery event as a lead's sequence activity.
 */
export const resendWebhook: WebhookSpec = { verify: (raw, headers, secret) => verifyResend(raw, headers, secret), parse: () => [] };

/**
 * Key check for the console: GET /domains (free, sends nothing). A full-access key lists the domains; a sending-only key is
 * refused there with "restricted_api_key", which still proves the key is real, and sending is all platform email needs.
 */
export async function resendCheckKey(secret: string, signal: AbortSignal, http: Http = (url, init) => fetch(url, init)): Promise<string> {
  let res;
  try { res = await http(`${RESEND_BASE}/domains`, { method: "GET", signal, headers: { authorization: `Bearer ${secret}`, accept: "application/json", "user-agent": "proveandlaunch" } }); }
  catch { if (signal.aborted) throw new ProviderError("timeout", "Resend took too long to answer"); throw new ProviderError("network", "Could not reach Resend"); }
  const text = await res.text();
  let name = "", count: number | null = null;
  try { const j = JSON.parse(text) as { name?: unknown; data?: unknown }; if (typeof j?.name === "string") name = j.name; if (Array.isArray(j?.data)) count = j.data.length; } catch { /* not JSON */ }
  if (res.status >= 200 && res.status < 300) return count === null ? "Key works" : `Key works · ${count} sending domain${count === 1 ? "" : "s"}`;
  if (res.status === 401 && name === "restricted_api_key") return "Key works · sending only";
  // Resend answers 400 "API key is invalid" for a key it doesn't know.
  if (res.status === 400 && /api key is invalid/i.test(text)) throw new ProviderError("auth", "Resend answered 400: API key is invalid");
  throw failure(res.status, text, res.headers.get("retry-after"));
}
