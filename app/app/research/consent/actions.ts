"use server";
import { revalidatePath } from "next/cache";
import * as Disclaimer from "@/modules/disclaimer";
import { can } from "@/modules/identity/permissions";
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
