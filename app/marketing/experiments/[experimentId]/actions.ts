/**
 * Server actions for the results and desired-outcome pages. Each module call checks the permission on the server for
 * the actor's own business, audits in the same transaction, and returns { ok: false, error } for anything the person
 * can fix. The UI hiding a button is never the check.
 */
"use server";
import { revalidatePath } from "next/cache";
import { after } from "next/server";
import * as Research from "@/products/prove/research";
import * as Outcomes from "@/products/prove/research/outcomes";
import * as Chat from "@/products/prove/research/chat";
import * as Reruns from "@/products/prove/research/reruns";
import * as Ads from "@/products/launch/ads";
import { requireActor, requestMeta } from "@/shared/security/request-context";

type R<T = unknown> = { ok: true; message: string; data: T } | { ok: false; error: string; field?: string };
const me = () => requireActor("business.read_own", { signIn: "/sign-in" });
const base = (id: string) => `/marketing/experiments/${id}`;

/** Starts a follow-up experiment from a finished one. */
export async function runFollowUp(experimentId: string): Promise<R<{ experimentId: string }>> {
  const r = await Research.followUp(await me(), await requestMeta(), experimentId);
  if (r.ok) revalidatePath(base(experimentId), "layout");
  return r;
}

/** Sends the run's buyer profile to the marketing lead for approval (then to sales). */
export async function sendBuyerProfile(experimentId: string): Promise<R<{ experimentId: string }>> {
  const r = await Research.sendBuyerProfile(await me(), await requestMeta(), experimentId);
  if (r.ok) revalidatePath(base(experimentId), "layout");
  return r;
}

/** Turns a winning ad option into a campaign draft for approval. */
export async function approveAdCopy(experimentId: string, optionLabel: string): Promise<R<{ draftId: string }>> {
  return Ads.createDraftFromExperiment(await me(), await requestMeta(), { experimentId, optionLabel });
}

/** Asks personas from a finished run a question, after the person accepted the credit cost. */
export async function askPersonas(experimentId: string, input: { personaIds: string[] | "all"; question: string; acceptedCredits: number }): Promise<R<{ chatId: string }>> {
  const r = await Chat.askPersonas(await me(), await requestMeta(), experimentId, input);
  if (r.ok) revalidatePath(`${base(experimentId)}/results`);
  return r;
}

/** Starts a desired-outcome goal for an experiment. */
export async function startOutcome(experimentId: string, target: unknown): Promise<R<{ goalId: string }>> {
  const r = await Outcomes.startOutcome(await me(), await requestMeta(), experimentId, { target: target as never });
  if (r.ok) revalidatePath(base(experimentId), "layout");
  return r;
}

/** Approves the next round of a goal, with the variants to keep and the accepted cost. */
export async function approveRound(experimentId: string, goalId: string, input: { round: number; keep: string[]; proposals: Record<string, string>; acceptedCredits: number }): Promise<R<{ round: number; experiments: string[] }>> {
  const r = await Outcomes.approveRound(await me(), await requestMeta(), goalId, input);
  if (r.ok) revalidatePath(`${base(experimentId)}/outcome`);
  return r;
}

/** Stops a desired-outcome goal. */
export async function stopOutcome(experimentId: string, goalId: string): Promise<R<undefined>> {
  const r = await Outcomes.stopOutcome(await me(), await requestMeta(), goalId);
  if (r.ok) revalidatePath(`${base(experimentId)}/outcome`);
  return r;
}

/** Reruns a finished experiment with chosen improvements (a member's become requests). New focus groups start building straight away. */
export async function startRerun(experimentId: string, input: Reruns.RerunInput): Promise<R<Reruns.RerunStarted>> {
  const actor = await me();
  const r = await Reruns.startRerun(actor, await requestMeta(), experimentId, input);
  if (r.ok) {
    const tenantId = actor.tenantId!;
    for (const id of r.data.prepare) after(() => Research.prepareNow(tenantId, id));
    revalidatePath(`${base(experimentId)}/results`);
  }
  return r;
}

/** The owner or a lead starts or declines a member's requested rerun. */
export async function decideRerun(experimentId: string, rerunId: string, input: { start: boolean; acceptedCredits: number }): Promise<R<{ experimentId: string | null; prepare: boolean }>> {
  const actor = await me();
  const r = await Reruns.decideRerun(actor, await requestMeta(), rerunId, input);
  if (r.ok) {
    const tenantId = actor.tenantId!, id = r.data.experimentId;
    if (r.data.prepare && id) after(() => Research.prepareNow(tenantId, id));
    revalidatePath(`${base(experimentId)}/results`);
  }
  return r;
}
