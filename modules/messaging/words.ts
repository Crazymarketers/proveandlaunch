/**
 * The super admin's word list for SMS (owner, 20 Dec 2026: "give super admin the right to input spam words. If these
 * users should send that SMS, we will take their credit but never submit to the provider"). Businesses get no list of
 * their own and never see this one.
 *
 * Each rule is a word or phrase with what happens when a text (or a sender name) contains it:
 * - spam: accepted and charged, then finished as undelivered and never sent (migration 0093);
 * - block: refused before acceptance, so never charged;
 * - hold: kept for the super admin's review before it goes.
 * The gateway reloads the list on a timer and matches whole words after undoing look-alike spellings ("l0an",
 * "b.e.t"), so a rule is written once in plain letters (sms/gateway policy/ContentFilter.kt).
 *
 * Kept apart from index.ts because the list is platform only (platform.sms.manage) and the rules are platform
 * tables behind forced row-level security.
 */
import "server-only";
import { z } from "zod";
import type { Actor } from "@/modules/identity/permissions";
import { audit } from "@/shared/security/audit";
import { asPlatform } from "./access";
import type { Meta, Result } from "./index";

const fail = (error: string, field?: string): { ok: false; error: string; field?: string } => ({ ok: false, error, ...(field ? { field } : {}) });
const meta4 = (m: Meta) => ({ ip: m.ip.slice(0, 100), userAgent: m.userAgent.slice(0, 400) });

/**
 * What a rule does. Warn (BetaSMS spec rule XIII, 21 Dec 2026): the message goes as normal, but the word is shown in
 * red in the business's message box with its reason, so the sender decides; it is the only kind a business can see.
 */
export const WORD_ACTIONS = ["spam", "block", "hold", "warn"] as const;
/** One of the actions the console offers. */
export type WordAction = (typeof WORD_ACTIONS)[number];

/** One rule on the list, as the console shows it. `action` may be "warn" for an old rule made outside the console. */
export type WordRule = {
  id: string; pattern: string; action: WordAction; appliesTo: "text" | "sender"; country: string | null; reason: string;
  createdAt: Date;
};

/** How many messages the spam words stopped (counts only; no text, number or business). */
export type SpamStopped = { lastDay: number; last30Days: number; businesses30Days: number };

/** The whole list, spam words first, then by word. It is short (hand-kept), so it isn't paged. */
export function listWordRules(actor: Actor): Promise<{ rules: WordRule[]; stopped: SpamStopped }> {
  return asPlatform(actor, async (q) => {
    const rules = (await q.query<{ id: string; pattern: string; action: WordRule["action"]; applies_to: WordRule["appliesTo"]; country: string | null;
      reason: string; created_at: Date }>(
      `select id, pattern, action, applies_to, country, reason, created_at from messaging.content_rules
        order by action = 'spam' desc, lower(pattern), applies_to, country nulls first limit 2000`)).rows;
    const s = (await q.query<{ last_day: string; last_30_days: string; businesses_30_days: string }>(
      "select last_day::text, last_30_days::text, businesses_30_days::text from messaging.platform_spam_stopped()")).rows[0];
    return {
      rules: rules.map((r) => ({ id: r.id, pattern: r.pattern, action: r.action, appliesTo: r.applies_to, country: r.country, reason: r.reason, createdAt: r.created_at })),
      stopped: { lastDay: Number(s?.last_day ?? 0), last30Days: Number(s?.last_30_days ?? 0), businesses30Days: Number(s?.businesses_30_days ?? 0) },
    };
  });
}

/** Why a rule exists, when the super admin leaves it blank. The database needs one; businesses never see it. */
const DEFAULT_REASON: Record<WordAction, string> = { spam: "Spam word", block: "Blocked word", hold: "Held for review", warn: "Networks may filter this word" };

const AddRule = z.object({
  // The gateway matches letters and digits only, so a rule with none of them would never match anything.
  pattern: z.string().trim().min(2, "Use at least 2 characters.").max(100, "Use at most 100 characters.")
    .refine((s) => /[\p{L}\p{N}]/u.test(s), "Use letters or digits: punctuation alone never matches."),
  action: z.enum(WORD_ACTIONS),
  appliesTo: z.enum(["text", "sender"]),
  reason: z.string().trim().max(200, "Keep the note under 200 characters.").optional(),
}).strict();

/**
 * Adds a word or phrase to the list, for every country: the gateway applies country rules everywhere for now
 * (sms/gateway Main.kt loadContentRules), so offering a country would promise something it doesn't do. The gateway
 * picks the rule up on its next reload, within a minute.
 */
export function addWordRule(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ id: string }>> {
  return asPlatform(actor, async (q) => {
    const p = AddRule.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the word.", p.error.issues[0]?.path.join("."));
    const reason = p.data.reason && p.data.reason.length >= 3 ? p.data.reason : DEFAULT_REASON[p.data.action];
    // A savepoint, so a duplicate becomes a plain answer instead of aborting the audit write that follows.
    await q.query("savepoint add_word");
    let id: string;
    try {
      id = (await q.query<{ id: string }>(
        `insert into messaging.content_rules(country, network, applies_to, pattern, action, reason, created_by)
         values ($1, null, $2, $3, $4, $5, $6) returning id`,
        [null, p.data.appliesTo, p.data.pattern, p.data.action, reason, actor.userId])).rows[0].id;
    } catch (e) {
      await q.query("rollback to savepoint add_word");
      if ((e as { code?: string }).code === "23505") return fail("That word is already on the list. Remove it first to change what it does.", "pattern");
      throw e;
    }
    await audit(q, { action: "sms.word_rule_added", targetType: "sms_word_rule", targetId: id, ...meta4(meta),
      metadata: { pattern: p.data.pattern, action: p.data.action, appliesTo: p.data.appliesTo } });
    const what = p.data.action === "spam" ? "Texts with it will be charged and not sent"
      : p.data.action === "block" ? "Texts with it will be refused" : "Texts with it will wait for review";
    return { ok: true, message: `Added "${p.data.pattern}". ${what} from the next minute.`, data: { id } };
  });
}

const RemoveRule = z.object({ id: z.string().uuid() }).strict();

/** Takes a word off the list. Messages it already stopped stay as they are. */
export function removeWordRule(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asPlatform(actor, async (q) => {
    const p = RemoveRule.safeParse(input);
    if (!p.success) return fail("That rule wasn't found. Refresh the list.");
    const gone = (await q.query<{ pattern: string; action: string; applies_to: string; country: string | null }>(
      "delete from messaging.content_rules where id = $1 returning pattern, action, applies_to, country", [p.data.id])).rows[0];
    if (!gone) return fail("That rule wasn't found. Refresh the list.");
    await audit(q, { action: "sms.word_rule_removed", targetType: "sms_word_rule", targetId: p.data.id, ...meta4(meta),
      metadata: { pattern: gone.pattern, action: gone.action, appliesTo: gone.applies_to, country: gone.country } });
    return { ok: true, message: `Removed "${gone.pattern}".`, data: undefined };
  });
}
