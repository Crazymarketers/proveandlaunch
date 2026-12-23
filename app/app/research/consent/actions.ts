/**
 * Server action for the AI simulation consent screen (`/app/research/consent`). Checks the person may use
 * research here; the disclaimer module checks again, validates the version and audits in one transaction.
 */
"use server";
import { revalidatePath } from "next/cache";
import * as Disclaimer from "@/products/prove/disclaimer";
import { can } from "@/platform/identity/permissions";
import { requireActor, requestMeta } from "@/shared/security/request-context";

/** Records the signed-in person's acceptance. The module checks the permission again, validates and audits in one transaction. */
export async function acceptDisclaimer(input: { version: number; understood: boolean }): Promise<Disclaimer.Result> {
  const actor = await requireActor("business.read_own", { signIn: "/sign-in" });
  if (!can(actor, "research.workspace", { tenantId: actor.tenantId })) return { ok: false, error: "Research isn’t part of your role." };
  const r = await Disclaimer.acceptDisclaimer(actor, await requestMeta(), input);
  revalidatePath("/app/research", "layout");
  revalidatePath("/marketing", "layout");
  return r;
}
