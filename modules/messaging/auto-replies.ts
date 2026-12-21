/**
 * A business's own wording for the automatic answers to HELP and STOP (migration 0109; docs/industry/sms/RULES.md,
 * IND-024). The gateway sends them where people can text back (short codes and phone numbers) in countries where the
 * super admin turned on "answer STOP and HELP" (messaging.country_replies.stop_help); without wording, a plain default
 * goes. Separate from the rest of the module because only these two settings belong to the owner and marketing lead
 * (sms.manage) and the gateway reads them through its own definer function, gw_auto_reply.
 *
 * Each answer must fit one text (160 plain characters, 70 with emoji or non-Latin letters), so a HELP never costs a
 * second part. No links (S-365): an answer is a free text to anyone who writes HELP, so it must not carry promotions; the
 * gateway also runs the super admin's spam and blocked words over it before sending. The super admin can turn answers
 * off for everyone and caps the platform's daily total (auto_reply_settings, S-363, S-364). Changes are audited in the
 * same transaction.
 */
import "server-only";
import { z } from "zod";
import type { Actor } from "@/modules/identity/permissions";
import { audit } from "@/shared/security/audit";
import { asBusiness, asPlatform } from "./access";
import { smsParts } from "./parts";

type Meta = { ip: string; userAgent: string };
type Result<T = undefined> = { ok: true; message: string; data: T } | { ok: false; error: string; field?: string };
const fail = (error: string, field?: string): Result<never> => ({ ok: false, error, field });

/** What is sent when a business hasn't written its own (the same words as gw_auto_reply in migration 0109). */
export const AUTO_REPLY_DEFAULTS = {
  help: "Reply STOP to stop texts from this number. For anything else, contact the business that texted you.",
  stop: "You're unsubscribed and won't get more texts from this sender.",
} as const;

/** The business's own answers; null means the default is sent. */
export type AutoReplies = { helpText: string | null; stopText: string | null };

/** The owner's or marketing lead's wording (sms.manage). */
export function autoReplies(actor: Actor): Promise<AutoReplies> {
  return asBusiness(actor, "sms.manage", async (q, tenantId) => {
    const r = (await q.query<{ help_text: string | null; stop_text: string | null }>(
      "select help_text, stop_text from messaging.auto_replies where tenant_id = $1", [tenantId])).rows[0];
    return { helpText: r?.help_text ?? null, stopText: r?.stop_text ?? null };
  });
}

// One text, so an answer is never billed (to us) as two; empty means "use the default".
const answer = z.string().trim().max(160, "Keep it to 160 characters, so it goes as one text.").optional()
  .refine((s) => !s || s.length >= 10, "Write at least 10 characters, or leave it empty for the standard answer.")
  .refine((s) => !s || smsParts(s).parts === 1, "That needs more than one text. With emoji or non-Latin letters, keep it to 70 characters.")
  .refine((s) => !s || !LINK.test(s), "Leave links out: give a phone number or email address instead.");

// A web address in any common form (scheme, www., or a name with a dot and a common ending). Emails are allowed.
const LINK = /(https?:\/\/|www\.|(^|[\s(])[a-z0-9-]+\.(com|net|org|ng|io|co|ly|me|info|biz|link|app|xyz|site|online|uk|gh|ke|za)(\/|\b)(?!@))/i;

/**
 * Saves the answers (sms.manage). The HELP answer should say who the business is and how to get help; the STOP answer
 * confirms they won't get more texts. Leaving one empty goes back to the default. Audited with lengths only.
 */
export function setAutoReplies(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  const p = z.object({ helpText: answer, stopText: answer }).strict().safeParse(input);
  if (!p.success) return Promise.resolve(fail(p.error.issues[0]?.message ?? "Check the answers.", p.error.issues[0]?.path.join(".")));
  const help = p.data.helpText || null, stop = p.data.stopText || null;
  return asBusiness(actor, "sms.manage", async (q, tenantId) => {
    await q.query(`insert into messaging.auto_replies(tenant_id, help_text, stop_text, updated_by) values ($1, $2, $3, app.current_user_id())
      on conflict (tenant_id) do update set help_text = excluded.help_text, stop_text = excluded.stop_text,
        updated_by = excluded.updated_by, updated_at = now()`, [tenantId, help, stop]);
    // The wording is the business's own content; the log keeps only whether each is set.
    await audit(q, { action: "sms.auto_replies_set", targetType: "sms_settings", targetId: tenantId, ip: meta.ip, userAgent: meta.userAgent,
      metadata: { help: help ? help.length : null, stop: stop ? stop.length : null } });
    return { ok: true, message: "Saved. New HELP and STOP replies get these answers.", data: undefined };
  });
}

/** The super admin's switch for every business and the platform's daily total of answers. */
export type AutoReplySettings = { enabled: boolean; dailyCap: number; answeredToday: number };

/** The settings and how many answers went in the last 24 hours (platform.sms.manage). */
export function autoReplySettings(actor: Actor): Promise<AutoReplySettings> {
  return asPlatform(actor, async (q) => {
    const r = (await q.query<{ enabled: boolean; daily_cap: number; n: number }>(`select s.enabled, s.daily_cap,
      (select count(*)::int from messaging.inbound_messages i where i.answered_at > now() - interval '1 day') n from messaging.auto_reply_settings s`)).rows[0];
    return { enabled: r.enabled, dailyCap: r.daily_cap, answeredToday: r.n };
  });
}

/** Turns answers on or off for everyone and sets the daily total (platform.sms.manage). Audited with before and after. */
export function setAutoReplySettings(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  const p = z.object({ enabled: z.boolean(), dailyCap: z.number().int().min(0).max(1_000_000, "Use at most 1,000,000 a day.") }).strict().safeParse(input);
  if (!p.success) return Promise.resolve(fail(p.error.issues[0]?.message ?? "Check the settings.", p.error.issues[0]?.path.join(".")));
  return asPlatform(actor, async (q) => {
    const before = (await q.query("select enabled, daily_cap from messaging.auto_reply_settings for update")).rows[0];
    await q.query("update messaging.auto_reply_settings set enabled = $1, daily_cap = $2, updated_by = app.current_user_id(), updated_at = now()", [p.data.enabled, p.data.dailyCap]);
    await audit(q, { action: "sms.auto_reply_settings_set", targetType: "sms_settings", targetId: "auto_replies", ip: meta.ip, userAgent: meta.userAgent,
      metadata: { before, after: { enabled: p.data.enabled, daily_cap: p.data.dailyCap } } });
    return { ok: true, message: p.data.enabled ? "Saved. Answers go within these limits." : "Saved. No answers go to HELP or STOP until you turn them back on.", data: undefined };
  });
}
