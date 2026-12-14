import "server-only";
import { can, type Actor } from "@/modules/identity/permissions";
import { marketingOnly } from "../page-guard";

/**
 * Every Marketing SMS page starts here: the marketing workspace (owner, marketing lead or member), then sms.send, which
 * also needs the SMS add-on on. Returns null when the person may open marketing but not SMS, so the page shows the
 * permission-denied state instead of a dead end; `manage` says whether they may handle keys and sender names.
 */
export async function smsPage(): Promise<{ actor: Actor; manage: boolean; canTopUp: boolean } | null> {
  const actor = await marketingOnly();
  const t = { tenantId: actor.tenantId };
  if (!can(actor, "sms.send", t)) return null;
  // Only the owner can open billing, so others are told who can top up instead of meeting a dead link (S-163).
  return { actor, manage: can(actor, "sms.manage", t), canTopUp: can(actor, "billing.manage", t) };
}
