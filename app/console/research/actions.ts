/** Research console actions. Checked on the server here (requireActor) and again in the module, which audits each change. */
"use server";
import { revalidatePath } from "next/cache";
import * as RC from "@/products/prove/research/console";
import { requireActor, requestMeta } from "@/shared/security/request-context";

async function act<I>(fn: (a: Awaited<ReturnType<typeof requireActor>>, m: RC.Meta, i: I) => Promise<RC.Result>, input: I): Promise<RC.Result> {
  const actor = await requireActor("platform.research");
  const r = await fn(actor, await requestMeta(), input);
  revalidatePath("/console/research");
  return r;
}
/** Switches a research engine on or off, with a reason (platform.research). */
export async function setEngineEnabled(i: { key: string; enabled: boolean; reason: string }) { return act(RC.setEngineEnabled, i); }
/** Rolls an engine back to its previous pinned version, with a reason (platform.research). */
export async function rollbackEngine(i: { key: string; reason: string }) { return act(RC.rollbackEngine, i); }
/** Sets a plan's research limits (platform.research). */
export async function setPlanLimits(i: Parameters<typeof RC.setPlanLimits>[2]) { return act(RC.setPlanLimits, i); }
