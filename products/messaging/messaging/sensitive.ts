/**
 * Sensitive campaigns (BetaSMS spec phase 4a, migration 0099): the one SQL rule for who may not read a sensitive
 * campaign's text, shared by the report download, retries and the campaign actions so they can't drift apart. Only a
 * type import, so any messaging file can use it without an import cycle.
 */
import type { Queryable } from "@/shared/db/client";

/**
 * SQL (messages m joined to campaigns c) that is true when the signed-in person may not see the text: the message is
 * from a sensitive campaign (0099) and they are neither the owner nor the person who made it (for a later send of a
 * repeating campaign, the person who made the first send). Scheduled work (system) sees texts it must send.
 */
export const SENSITIVE_HIDDEN = `(coalesce(c.sensitive, false) and coalesce(app.current_role(), '') not in ('owner', 'system')
  and c.created_by is distinct from app.current_user_id()
  and not exists (select 1 from messaging.campaigns r0 where r0.id = c.repeat_of and r0.created_by = app.current_user_id()))`;


/** What someone else is told when they try to fill, start or resume a sensitive campaign. */
export const SENSITIVE_REFUSAL = "This campaign is sensitive. Only the owner and the person who made it can add numbers to it or send it.";

/**
 * Null when the signed-in person may change what a campaign sends to (add numbers or groups, start, resume), else the
 * refusal (finding S-282): adding your own number to someone else's sensitive draft and sending it would show you the
 * text. Pausing and stopping stay open to anyone who sees the campaign, since they reveal nothing.
 */
export async function sensitiveRefusal(q: Queryable, campaignId: string): Promise<string | null> {
  const r = (await q.query<{ hidden: boolean }>(`select ${SENSITIVE_HIDDEN} hidden from messaging.campaigns c where c.id = $1`, [campaignId])).rows[0];
  return r?.hidden ? SENSITIVE_REFUSAL : null;
}
