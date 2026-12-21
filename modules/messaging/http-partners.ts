/**
 * Partners we buy SMS from that only offer an HTTP API (owner, 21 Dec 2026: "We need to get SMS through third party
 * who provide HTTP as their connection request ... when we're buying SMS from them"). Every HTTP SMS API names its
 * fields differently, so the super admin describes the partner once as a profile (migration 0107) and the gateway's
 * HttpProfile reads it; the rules here are the same as the gateway's, so a profile saved here always loads there.
 *
 * Each partner also gets its own delivery-report address with a secret in it (partners rarely sign reports), made from
 * SMS_PARTNER_KEY exactly as the gateway checks it (PartnerReports.kt). Only the super admin sees it, in the console.
 */
import "server-only";
import { createHmac } from "node:crypto";
import { z } from "zod";

const NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const field = z.string().trim().regex(NAME, "Use letters, digits, dots, dashes or underscores (a dotted path like data.0.id works too).");
const STATES = ["DELIVRD", "UNDELIV", "EXPIRED", "REJECTD", "DELETED", "UNKNOWN"] as const;
// Headers we set ourselves, or that would change how the request is read.
// Field names that usually carry a secret.
const CREDENTIAL = /key|secret|token|pass|pwd|auth|sign|hash|credential/i;
const RESERVED = new Set(["host", "content-length", "content-type", "transfer-encoding", "connection", "user-agent"]);

/** One HTTP partner's profile, as saved in messaging.partners.http_profile and read by the gateway. */
export const HttpProfile = z.object({
  path: z.string().trim().regex(/^\/[A-Za-z0-9/_.~%{}-]{0,200}$/, "Start the path with / and use no spaces or query (the secret never goes in the address).")
    .refine((p) => !p.includes(".."), "The path can't contain ..").default("/"),
  body: z.enum(["json", "form"]).default("json"),
  auth: z.enum(["bearer", "basic", "header", "body"]).default("bearer"),
  auth_name: z.string().trim().max(64).optional(),
  to: field.default("to"),
  from: field.default("from"),
  text: field.default("text"),
  number: z.enum(["digits", "plus"]).default("digits"),
  report_url: field.optional(),
  ref: field.optional(),
  extra: z.record(field, z.string().max(100)).refine((r) => Object.keys(r).length <= 20, "At most 20 fixed fields.").default({}),
  id: field.default("id"),
  report: z.object({
    list: field.optional(),
    id: field.default("id"),
    status: field.default("status"),
    error: field.optional(),
    states: z.record(z.string().trim().min(1).max(40), z.enum(STATES)).refine((r) => Object.keys(r).length <= 30, "At most 30 status words.").default({}),
  }).strict().default({ id: "id", status: "status", states: {} }),
}).strict().superRefine((p, ctx) => {
  if (p.auth === "header" && !(p.auth_name && /^[A-Za-z0-9-]{1,64}$/.test(p.auth_name) && !RESERVED.has(p.auth_name.toLowerCase())))
    ctx.addIssue({ code: "custom", path: ["auth_name"], message: "Name the header the key goes in, like X-API-Key." });
  if (p.auth === "body" && !(p.auth_name && NAME.test(p.auth_name)))
    ctx.addIssue({ code: "custom", path: ["auth_name"], message: "Name the field the key goes in, like api_key." });
  // Fixed fields are plain text the app can read and the audit log keeps for good, so no secret goes there (S-349).
  for (const k of Object.keys(p.extra)) if (CREDENTIAL.test(k))
    ctx.addIssue({ code: "custom", path: ["extra", k], message: "Put keys and passwords in the partner's API key, not in a fixed field." });
  if (!Object.values(p.report.states).includes("DELIVRD"))
    ctx.addIssue({ code: "custom", path: ["report", "states"], message: "Say which status word means delivered, or no message will ever show as delivered." });
});
/** A checked HTTP partner profile, as the gateway reads it. */
export type HttpProfile = z.infer<typeof HttpProfile>;

/**
 * The secret part of a partner's report address: base64url HMAC-SHA256 of "sms-partner-report:<id>" under
 * SMS_PARTNER_KEY, the same as the gateway's PartnerReportTokens.
 */
export function partnerReportToken(partnerId: string, key: Buffer): string {
  return createHmac("sha256", key).update(`sms-partner-report:${partnerId}`).digest("base64url");
}

/**
 * The address to give an HTTP partner for its delivery reports, or null until SMS_GATEWAY_PUBLIC_URL (the gateway's
 * public https address, the same as its SMSGW_PUBLIC_URL) is set.
 */
export function partnerReportUrl(partnerId: string, key: Buffer): string | null {
  const base = process.env.SMS_GATEWAY_PUBLIC_URL?.trim();
  if (!base) return null;
  return `${base.replace(/\/+$/, "")}/v1/partner-reports/${partnerId}/${partnerReportToken(partnerId, key)}`;
}

/** [partnerReportUrl] with SMS_PARTNER_KEY read here, or null when either it or the public address isn't set. */
export function partnerReportUrlFromEnv(partnerId: string): string | null {
  const k = process.env.SMS_PARTNER_KEY;
  if (!k) return null;
  const key = Buffer.from(k, "base64");
  return key.length === 32 ? partnerReportUrl(partnerId, key) : null;
}
