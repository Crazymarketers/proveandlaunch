/**
 * Research workspace actions. Each checks research.workspace on the server here (requireActor answers 403) and again
 * inside the research module, which also scopes everything to the signed-in person's business.
 */
"use server";
import { revalidatePath } from "next/cache";
import { after } from "next/server";
import * as Research from "@/products/prove/research";
import { requireActor, requestMeta } from "@/shared/security/request-context";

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

/**
 * Starts gathering evidence and drafting the focus group (the shared research layer does the work in the background).
 * Once the answer has gone back, the preparation starts straight away (after(): the Worker's waitUntil) rather than at
 * the scheduled worker's next turn, which can be up to five minutes away. The scheduled worker stays as the backup.
 */
export async function prepareExperiment(id: string) {
  const actor = await who();
  const r = await Research.prepare(actor, await requestMeta(), id);
  if (r.ok && actor.tenantId) { const tenantId = actor.tenantId; after(() => Research.prepareNow(tenantId, id)); }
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
/** Edits one person in the focus group (marketing lead or owner: the module checks research.approve). */
export async function editGroupPersona(id: string, personaId: string, patch: Parameters<typeof Research.editFocusGroupPersona>[4]) {
  const r = await Research.editFocusGroupPersona(await who(), await requestMeta(), String(id), String(personaId), patch);
  revalidatePath(`/marketing/experiments/${id}`);
  return r;
}
/** Takes a person out of the focus group; they stay in the library (research.approve, checked in the module). */
export async function removeGroupPersona(id: string, personaId: string) {
  const r = await Research.removeFromFocusGroup(await who(), await requestMeta(), String(id), String(personaId));
  revalidatePath(`/marketing/experiments/${id}`);
  return r;
}
/** Takes an approved focus group back to review, to change who is in it before the run (research.approve, in the module). */
export async function reopenGroup(id: string) {
  const r = await Research.reopenFocusGroup(await who(), await requestMeta(), String(id));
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

const fromB64 = (s: string) => Uint8Array.from(Buffer.from(String(s).slice(0, 200), "base64"));

/**
 * Starts a research file upload (video, sound, picture, or a spoken brief answer). `head` is the file's first 64
 * bytes, base64: its real type is checked on the server before any part is sent. Parts then go to
 * /api/research/media/{assetId}/parts/{n}.
 */
export async function startMediaUploadAction(input: { kind: Research.MediaKind; bytes: number; head: string; purpose?: "research" | "voice" }) {
  return Research.startMediaUpload(await who(), await requestMeta(), { kind: input.kind, bytes: Number(input.bytes), head: fromB64(input.head), purpose: input.purpose });
}
/** Finishes an upload once every part is in; the file is then checked and looked at in the background. */
export async function completeMediaUploadAction(assetId: string) {
  return Research.completeMediaUpload(await who(), await requestMeta(), { assetId: String(assetId) });
}
/** Deletes a research file (its uploader, an owner or a marketing lead). */
export async function deleteMediaAction(assetId: string) {
  const r = await Research.deleteMediaAsset(await who(), await requestMeta(), String(assetId));
  revalidatePath("/app/research");
  return r;
}
/** Where each of these files is: checking, ready or refused (with the reason), for the upload rows to follow along. */
export async function mediaStatusAction(ids: string[]) {
  const r = await Research.listMediaAssets(await who());
  if (!r.ok) return r;
  const want = new Set(ids.slice(0, 20).map(String));
  return { ok: true as const, data: r.data.filter((a) => want.has(a.assetId)).map((a) => ({ assetId: a.assetId, kind: a.kind, status: a.status })) };
}
/** "What we saw and heard" in one file, once it is ready. */
export async function mediaEvidenceAction(assetId: string) {
  return Research.mediaSummaryFor(await who(), String(assetId));
}

/*
 * The smart brief. Each action checks research.workspace here and again in the research module; the business's words
 * stay in its own rows and are never written to the audit log.
 */
type BriefBasics = { description: string; url?: string | null; audience?: string | null; media?: string[] };
/** Starts a brief from what the business says it does, its website, audience and files. */
export async function startBriefAction(input: BriefBasics) {
  return Research.startBrief(await who(), await requestMeta(), input);
}
/**
 * Fills a new brief from the business's website address or name: we read the site safely and search the public web,
 * then suggest every field. Waits for the answer (usually under a minute); nothing runs until the person continues.
 */
export async function autofillBriefAction(input: { target: string }) {
  const actor = await who();
  const r = await Research.autofillBrief(actor, await requestMeta(), { target: String(input?.target ?? "").slice(0, 400) });
  if (!r.ok) return r;
  return Research.briefFor(actor, r.data.briefId);
}
/**
 * Continue on the brief step: reads the brief the person typed or dictated and returns what fills the next steps
 * (audience, locations, job titles, the model's inputs). The research AI model when it is set up, simple rules from
 * the brief's own words when not. Nothing is saved to the experiment; the person checks every step.
 */
export async function readBriefAction(input: { brief: string; modelType: "ad_test" | "idea_test" | "reaction" | "market" }) {
  return Research.readTypedBrief(await who(), await requestMeta(), { brief: String(input?.brief ?? "").slice(0, 4100), modelType: input?.modelType });
}
/** Changes what the brief says (its words, website, audience or files). */
export async function updateBriefAction(briefId: string, input: BriefBasics) {
  return Research.updateBrief(await who(), await requestMeta(), String(briefId), input);
}
/** A typed answer to one of our questions. */
export async function answerBriefAction(briefId: string, input: { question: string; answer: string }) {
  return Research.addTextTurn(await who(), await requestMeta(), String(briefId), input);
}
/** A spoken answer: a recording uploaded with purpose "voice", written out by our own speech-to-text, then deleted. */
export async function answerBriefAloudAction(briefId: string, input: { question: string; assetId: string }) {
  return Research.addSpokenTurn(await who(), await requestMeta(), String(briefId), input);
}
/** Asks for suggestions for every field (worked on in the background). */
export async function suggestBriefAction(briefId: string) {
  return Research.suggestBrief(await who(), await requestMeta(), String(briefId));
}
/** The brief with every field's suggestion, where it came from, and what was kept. */
export async function briefAction(briefId: string) {
  return Research.briefFor(await who(), String(briefId));
}
/** Keeps a suggestion, sets a person's own value, or (value null) goes back to the suggestion. */
export async function setBriefFieldAction(briefId: string, input: { field: string; value?: unknown; keepSuggestion?: boolean }) {
  return Research.setBriefField(await who(), await requestMeta(), String(briefId), input);
}
/** The chosen model's form, filled in from the brief. Nothing is saved. */
export async function briefPrefillAction(briefId: string, modelType: "ad_test" | "idea_test" | "reaction" | "market") {
  return Research.briefPrefill(await who(), String(briefId), modelType);
}

/** "What's happening" behind an experiment: files, steps and the background worker's turn (research.workspace). */
export async function experimentActivity(id: string) {
  return Research.experimentActivity(await who(), String(id));
}
