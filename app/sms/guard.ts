import "server-only";
import { forbidden } from "next/navigation";
import { can, notEntitled, type Actor } from "@/modules/identity/permissions";
import { requireActor } from "@/shared/security/request-context";

/**
 * Every SMS page starts here. SMS is its own area (owner, 14 Dec 2026), not part of Marketing, so it needs only the
 * SMS add-on, whatever else the business has. A business without the add-on gets a 403; a person whose role can't send
 * (sms.send: the owner and the Marketing department) gets null and the page shows the permission-denied state.
 * `manage` says whether they may handle keys and sender names; `canTopUp` whether they may open billing.
 */
export async function smsPage(): Promise<{ actor: Actor; manage: boolean; canTopUp: boolean } | null> {
  const actor = await requireActor("business.read_own", { signIn: "/sign-in" });
  if (notEntitled(actor, "sms.send")) forbidden();
  const t = { tenantId: actor.tenantId };
  if (!can(actor, "sms.send", t)) return null;
  // Only the owner can open billing, so others are told who can top up instead of meeting a dead link (S-163).
  return { actor, manage: can(actor, "sms.manage", t), canTopUp: can(actor, "billing.manage", t) };
}
