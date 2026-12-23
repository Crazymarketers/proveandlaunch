/**
 * Server actions for the console's opt-outs and deletion page. Each checks privacy.manage on the server
 * (requireActor); the module checks again and audits in the same transaction. Only ids go back to the browser.
 */
"use server";
import { revalidatePath } from "next/cache";
import * as P from "@/platform/privacy";
import "./erasers"; // every module's part of a deletion, so privacy never imports them
import { requireActor, requestMeta } from "@/shared/security/request-context";

type Out = { ok: true; message: string; data?: Record<string, unknown> } | { ok: false; error: string; field?: string };
async function act<T>(fn: (a: Awaited<ReturnType<typeof requireActor>>, m: P.Meta) => Promise<P.Result<T>>): Promise<Out> {
  const actor = await requireActor("privacy.manage");
  const r = await fn(actor, await requestMeta());
  revalidatePath("/console", "layout");
  return r.ok ? { ok: true, message: r.message } : r;
}

/** Adds to the shared opt-out list (privacy.manage). */
export async function addOptOut(i: { value: string; note: string }) { return act((a, m) => P.addOptOut(a, m, i)); }
/** Removes from the shared opt-out list, with a reason (privacy.manage). */
export async function removeOptOut(i: { id: string; reason: string }) { return act((a, m) => P.removeOptOut(a, m, i)); }
/** Logs a deletion request received outside the app (privacy.manage). */
export async function logDeletionRequest(i: { email: string; phone: string; channel: string; note: string }) { return act((a, m) => P.logDeletionRequest(a, m, i)); }
/** Deletes the person's data everywhere; the admin types to confirm (privacy.manage). */
export async function completeDeletion(i: { id: string; typed: string }) { return act((a, m) => P.completeDeletion(a, m, i)); }
/** Cancels a deletion request, with a reason (privacy.manage). */
export async function cancelDeletion(i: { id: string; reason: string }) { return act((a, m) => P.cancelDeletion(a, m, i)); }
