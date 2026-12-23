/**
 * Learning page server actions: record a manual post-launch signal (checked on the server in the module).
 */
"use server";
import { revalidatePath } from "next/cache";
import { recordManualSignal } from "@/products/prove/learning/manual";
import { can } from "@/platform/identity/permissions";
import { requireActor, requestMeta } from "@/shared/security/request-context";

/** What recording a manual signal returns. */
export type SignalOut = { ok: true; message: string } | { ok: false; error: string; field?: string };

/** Logs a post-launch result. learning.record_signal (marketing lead or owner) is checked here and again in the module. */
export async function logManualSignal(input: { experimentId: string; dimension: string; actual: string; observation: string; metric: string; value: string; observedAt: string }): Promise<SignalOut> {
  const actor = await requireActor("business.read_own", { signIn: "/sign-in" });
  if (!can(actor, "learning.record_signal", { tenantId: actor.tenantId })) return { ok: false, error: "Only a marketing lead or the owner can log results." };
  const r = await recordManualSignal(actor, await requestMeta(), input as never);
  if (!r.ok) return r;
  revalidatePath("/marketing/learning");
  return { ok: true, message: r.message };
}
