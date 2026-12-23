/**
 * The SMS area's page guard, shared by every page under `/sms`, so the add-on check, the permission check and the
 * choice of department space are made the same way on every SMS screen.
 */
import "server-only";
import { forbidden } from "next/navigation";
import { can, notEntitled, type Actor } from "@/platform/identity/permissions";
import { requireActor } from "@/shared/security/request-context";
import { departmentOf, type SmsDepartment } from "./departments";

/**
 * Every SMS page starts here. SMS is its own area (owner, 14 Dec 2026), not part of Marketing, so it needs only the
 * SMS add-on, whatever else the business has. A business without the add-on gets a 403. Since 20 Dec 2026 every
 * department sends (sms.send): the owner, marketing, sales, research and front desk, each from its own SMS space;
 * a role outside those gets null and the page shows the permission-denied state.
 *
 * `manage`: keys, webhook and sender names. `canTopUp`: may open billing. `allocate`: may set staff allowances
 * (owner). `department`: whose SMS space this is, which picks the space's name and what it shows first.
 */
export async function smsPage(): Promise<{ actor: Actor; manage: boolean; canTopUp: boolean; allocate: boolean; department: SmsDepartment } | null> {
  const actor = await requireActor("business.read_own", { signIn: "/sign-in" });
  if (notEntitled(actor, "sms.send")) forbidden();
  const t = { tenantId: actor.tenantId };
  const department = departmentOf(actor.role);
  if (!can(actor, "sms.send", t) || !department) return null;
  // Only the owner can open billing, so others are told who can top up instead of meeting a dead link (S-163).
  return { actor, manage: can(actor, "sms.manage", t), canTopUp: can(actor, "billing.manage", t), allocate: can(actor, "sms.allocate", t), department };
}
