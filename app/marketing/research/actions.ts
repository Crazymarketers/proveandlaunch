"use server";
import { revalidatePath } from "next/cache";
import * as Research from "@/modules/research";
import { requireActor, requestMeta } from "@/shared/security/request-context";

/**
 * Research workspace actions. Each checks research.workspace on the server here (requireActor answers 403) and again
 * inside the research module, which also scopes everything to the signed-in person's business.
 */
const who = () => requireActor("research.workspace");

/** Saves a new experiment draft (research.workspace). */
export async function saveExperiment(input: Parameters<typeof Research.createExperiment>[2]) {
  const r = await Research.createExperiment(await who(), await requestMeta(), input);
  revalidatePath("/marketing/experiments");
  return r;
}
/** An Ad test image. Type and size are checked on the server by the research module (PNG, JPEG or WebP, up to 1.5 MB). */
export async function uploadAdImageAction(fd: FormData) {
  const actor = await who(); // who's asking comes first, before the upload is even looked at
  const f = fd?.get("image");
  if (!(f instanceof File) || f.size === 0) return { ok: false as const, error: "Choose an image to upload." };
  if (f.size > 2_000_000) return { ok: false as const, error: "Each image can be up to 1.5 MB." };
  return Research.uploadAdImage(actor, await requestMeta(), { bytes: new Uint8Array(await f.arrayBuffer()) });
}

/** Starts gathering evidence and drafting the focus group (the shared research layer does the work in the background). */
export async function prepareExperiment(id: string) {
  const r = await Research.prepare(await who(), await requestMeta(), id);
  revalidatePath(`/marketing/experiments/${id}`);
  return r;
}
/** An experiment's status, for polling (research.workspace). */
export async function experimentStatus(id: string) {
  return Research.getStatus(await who(), id);
}
/** An experiment's focus group (research.workspace). */
export async function focusGroup(id: string) {
  return Research.focusGroupFor(await who(), id);
}
/** Marketing lead or owner only: the research module checks research.approve. */
export async function approveGroup(id: string) {
  const r = await Research.approveFocusGroup(await who(), await requestMeta(), id);
  revalidatePath(`/marketing/experiments/${id}`);
  return r;
}
/** A run's cost estimate (research.workspace). */
export async function costEstimate(id: string) {
  return Research.estimateCost(await who(), id);
}
/** Runs with the estimate the person saw; if the cost has changed since, the module refuses and saves the new one. */
export async function runExperiment(id: string, acceptedEstimateId: string) {
  const r = await Research.run(await who(), await requestMeta(), id, { acceptedEstimateId });
  revalidatePath(`/marketing/experiments/${id}`);
  return r;
}
/** Cancels an experiment (research.workspace). */
export async function cancelExperiment(id: string) {
  const r = await Research.cancel(await who(), await requestMeta(), id);
  revalidatePath(`/marketing/experiments/${id}`);
  return r;
}
/** Polled by the live progress screen while a run is going. */
export async function experimentProgress(id: string) {
  return Research.progress(await who(), id);
}
