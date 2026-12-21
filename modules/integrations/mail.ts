/**
 * Platform email delivery (invites, sign-up codes, password resets and notices, security alerts, billing receipts).
 * Each send runs as a provider job (timeout, retries with backoff, rate limit, breaker, call log) with an idempotency
 * key, and is written to the delivery log by the recipient's fingerprint and domain only, never the address or body.
 * Delivery events from the provider's signed webhooks update the log; a hard bounce, complaint, suppression or failure
 * raises a security alert for the super admin (one per kind of email per day). The provider keeps its own suppression
 * list after hard bounces and complaints, so a blocked address isn't tried again.
 *
 * Settings: MAIL_FROM ("ProveAndLaunch <no-reply@mail.example.com>", on the verified sending domain) and optional
 * MAIL_REPLY_TO.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";
import type { Mail } from "@/shared/mail/mailer";
import { hashSubject } from "@/modules/privacy";
import { raiseAlert } from "@/modules/admin/alerts";
import { getAdapter, isSwitchedOn, resolveMail } from "./catalog";
import { ProviderError } from "./errors";
import { asPlatform, runProviderJob } from "./runtime";
import { RESEND_KEY, type MailEvent, type MailEventType } from "./adapters/resend";
import type { WebhookResult } from "./webhooks";

/** The adapter that carries platform email. */
export const MAIL_PROVIDER = RESEND_KEY;
/** How long the platform email delivery log is kept. */
export const MAIL_LOG_DAYS = 180;

/** Platform email can't be sent right now (switched off, no sender, or the provider is failing). */
export class MailUnavailable extends Error {
  constructor(why: string) { super(why); this.name = "MailUnavailable"; }
}

const FROM = /^(?:[A-Za-z0-9 ._'&-]{1,60} )?<?[^\s@<>,;"]{1,64}@[a-z0-9.-]{1,200}\.[a-z]{2,}>?$/i;
const PLAIN = /^[^\s@<>,;"]{1,64}@[a-z0-9.-]{1,200}\.[a-z]{2,}$/i;

/** The sender. Refused when unset or malformed, so nothing goes out from an unverified address by accident. */
export function mailSender(): { from: string; replyTo: string | null } {
  const from = (process.env.MAIL_FROM ?? "").trim();
  if (!FROM.test(from)) throw new MailUnavailable("MAIL_FROM isn't set to an address on the verified sending domain");
  const reply = (process.env.MAIL_REPLY_TO ?? "").trim();
  return { from, replyTo: reply && PLAIN.test(reply) ? reply : null };
}

const domainOf = (to: string) => to.split("@").pop()!.toLowerCase().slice(0, 120);

async function record(m: Mail, status: "sent" | "failed", providerId: string | null, error?: string) {
  await asPlatform((q) => q.query(`insert into integrations.mail_messages(provider_key, provider_message_id, template, tenant_id, recipient_hash, recipient_domain, status, error)
    values ($1, $2, $3, $4, $5, $6, $7, $8)`, [MAIL_PROVIDER, providerId, m.template, m.tenantId, hashSubject("email", m.to), domainOf(m.to), status, error?.slice(0, 200) ?? null]));
}

/** Sends one rendered platform email. Throws when it couldn't be handed to the provider; the failure is logged. */
export async function sendPlatformMail(m: Mail): Promise<void> {
  const def = getAdapter(MAIL_PROVIDER);
  const impl = resolveMail(MAIL_PROVIDER);
  if (!def || !impl || !isSwitchedOn(def)) throw new MailUnavailable("Platform email is switched off");
  const sender = mailSender();
  try {
    const r = await runProviderJob(MAIL_PROVIDER, { tenantId: m.tenantId, userId: null }, "sendEmail", { template: m.template },
      (signal) => impl.send({ ...sender, to: m.to, subject: m.subject, html: m.html, text: m.text, template: m.template, idempotencyKey: m.key }, signal));
    await record(m, "sent", r.id);
  } catch (e) {
    await record(m, "failed", null, e instanceof ProviderError ? e.kind : "error").catch(() => undefined);
    throw e;
  }
}

// ---------- Delivery events ----------

/** How far along an email is; a later event never moves it back (a late "delivered" after a complaint, say). */
const STATUS: Partial<Record<MailEventType, { status: string; rank: number }>> = {
  sent: { status: "sent", rank: 1 }, delivery_delayed: { status: "delayed", rank: 2 }, delivered: { status: "delivered", rank: 3 },
  bounced: { status: "bounced", rank: 5 }, failed: { status: "failed", rank: 5 }, suppressed: { status: "suppressed", rank: 5 }, complained: { status: "complained", rank: 6 },
};
const RANK: Record<string, number> = { sent: 1, failed: 1, delayed: 2, delivered: 3, bounced: 5, suppressed: 5, complained: 6 };

/** How each email template is named in the delivery log. */
export const TEMPLATE_LABEL: Record<string, string> = {
  signup_code: "A sign-up code", invite: "An invitation", password_reset: "A password reset", password_changed: "A password-changed notice", two_step_off: "A two-step-off notice",
  security_alert: "A security alert", billing_receipt: "A billing receipt",
  sms_report_ready: "A scheduled SMS report link",
};
const WHAT: Partial<Record<MailEventType, string>> = { bounced: "bounced", complained: "was marked as spam", suppressed: "was blocked (address on the suppression list)", failed: "failed to send" };

/** A problem the super admin should hear about. A temporary bounce is only logged: the provider keeps trying. */
const isProblem = (e: MailEvent) => e.type === "complained" || e.type === "failed" || e.type === "suppressed" || (e.type === "bounced" && e.bounceType !== "Temporary");

/**
 * Records verified delivery events. Events for email we didn't send (another product on the same provider team) are
 * claimed as ignored. Each event is claimed once by its id, so a redelivery changes nothing.
 */
export async function onMailEvents(providerKey: string, events: MailEvent[]): Promise<WebhookResult> {
  const outcomes: string[] = [];
  for (const e of events) {
    outcomes.push(await asPlatform(async (q) => {
      const msg = e.emailId ? (await q.query<{ id: string; template: string; tenant_id: string | null; status: string }>(
        "select id, template, tenant_id, status from integrations.mail_messages where provider_key = $1 and provider_message_id = $2", [providerKey, e.emailId])).rows[0] : undefined;
      const ours = !!msg || e.ours;
      const kind = `email.${e.type}`.slice(0, 40);
      const claimed = (await q.query<{ ok: boolean }>("select integrations.claim_webhook($1, $2, null, $3, $4) ok", [providerKey, e.eventId, kind, ours ? "published" : "ignored"])).rows[0].ok;
      if (!claimed) return "duplicate";
      if (!ours) return "ignored";
      const template = msg?.template ?? e.template;
      await q.query(`insert into integrations.mail_events(message_id, provider_key, event_type, template, bounce_type, bounce_sub_type, recipient_domain, tenant_id, occurred_at)
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [msg?.id ?? null, providerKey, e.type, template, e.bounceType, e.bounceSubType, e.recipientDomain, msg?.tenant_id ?? null, e.at]);
      // A temporary bounce means the provider is still trying: the email is delayed, not bounced.
      const next = e.type === "bounced" && e.bounceType === "Temporary" ? STATUS.delivery_delayed : STATUS[e.type];
      if (msg && next && next.rank > (RANK[msg.status] ?? 0))
        await q.query("update integrations.mail_messages set status = $2, last_event_at = $3 where id = $1", [msg.id, next.status, e.at]);
      // An alert email that bounces isn't alerted by email again (it would loop); it shows on System health.
      if (isProblem(e) && template !== "security_alert") {
        const day = e.at.slice(0, 10);
        await raiseAlert(q, {
          kind: "email_delivery", severity: e.type === "complained" ? "high" : "medium", ref: `${e.type}:${template ?? "unknown"}:${day}`, label: "Email delivery",
          summary: `${TEMPLATE_LABEL[template ?? ""] ?? "A platform"} email ${WHAT[e.type]}${e.recipientDomain ? ` (${e.recipientDomain})` : ""}`, tenantId: msg?.tenant_id ?? null,
        });
      }
      return "published";
    }));
  }
  return { status: 200, outcome: (outcomes.length === 1 ? outcomes[0] : "processed") as WebhookResult["outcome"] };
}

// ---------- The console's view ----------

/** The super admin's view of platform email: switched on, sender set, and recent delivery counts. */
export type MailDelivery = {
  days: number; switchedOn: boolean; senderSet: boolean;
  counts: { sent: number; delivered: number; delayed: number; bounced: number; complained: number; failed: number; suppressed: number };
  problems: { at: Date; template: string; event: string; domain: string | null; tenantId: string | null }[];
};

/** Super admin console (platform transaction): what platform email did over the last days. Never an address. */
export async function mailDelivery(q: Queryable, days = 7): Promise<MailDelivery> {
  const c = (await q.query<{ status: string; n: number }>(`select status, count(*)::int n from integrations.mail_messages
    where provider_key = $1 and created_at > now() - make_interval(days => $2) group by status`, [MAIL_PROVIDER, days])).rows;
  const counts = { sent: 0, delivered: 0, delayed: 0, bounced: 0, complained: 0, failed: 0, suppressed: 0 };
  for (const r of c) if (r.status in counts) counts[r.status as keyof typeof counts] += r.n;
  // "Sent" is everything handed over, whatever happened after.
  counts.sent = Object.entries(counts).reduce((a, [k, v]) => (k === "failed" ? a : a + v), 0);
  const problems = (await q.query<{ occurred_at: Date; template: string | null; event_type: string; recipient_domain: string | null; tenant_id: string | null }>(
    `select occurred_at, template, event_type, recipient_domain, tenant_id from integrations.mail_events
     where provider_key = $1 and occurred_at > now() - make_interval(days => $2)
       and (event_type in ('complained','failed','suppressed') or (event_type = 'bounced' and coalesce(bounce_type, '') <> 'Temporary'))
     order by occurred_at desc limit 20`, [MAIL_PROVIDER, days])).rows;
  const def = getAdapter(MAIL_PROVIDER);
  let senderSet = true;
  try { mailSender(); } catch { senderSet = false; }
  return {
    days, switchedOn: !!def && isSwitchedOn(def), senderSet, counts,
    problems: problems.map((p) => ({ at: p.occurred_at, template: p.template ?? "unknown", event: p.event_type, domain: p.recipient_domain, tenantId: p.tenant_id })),
  };
}

/** Retention: the delivery log is kept for MAIL_LOG_DAYS. */
export async function purgeMailLog(q: Queryable, days = MAIL_LOG_DAYS): Promise<number> {
  await q.query("delete from integrations.mail_events where occurred_at < now() - make_interval(days => $1)", [days]);
  return (await q.query("delete from integrations.mail_messages where created_at < now() - make_interval(days => $1)", [days])).rowCount ?? 0;
}
