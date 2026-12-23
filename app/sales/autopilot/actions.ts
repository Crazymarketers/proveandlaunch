/**
 * Server actions for Autopilot (`/sales/autopilot`) and the shared "AI auto follow-up" dialog.
 * Each one checks the sales workspace permission for the actor's own business; the module checks again
 * (owner-only settings, own drafts only, autonomy ceilings, send window, daily limits) and audits in the same transaction.
 */
"use server";
import { revalidatePath } from "next/cache";
import * as AP from "@/platform/ai/autopilot";
import { can } from "@/platform/identity/permissions";
import { partRefusal, type PartKey } from "@/platform/identity/parts";
import { requireActor, requestMeta } from "@/shared/security/request-context";

type Out = { ok: true; message: string; data?: Record<string, unknown> } | { ok: false; error: string; field?: string };
type Res = { ok: true; message: string; data?: unknown } | { ok: false; error: string; field?: string };
type Actor = Awaited<ReturnType<typeof requireActor>>;
type Meta = Awaited<ReturnType<typeof requestMeta>>;

/**
 * Runs one Autopilot command for a signed-in owner or salesperson and refreshes the sales pages. Refused when Autopilot
 * is switched off, except the commands that stop something (part null), which always work.
 */
async function act(fn: (a: Actor, m: Meta) => Promise<Res>, part: PartKey | null = "launch.sales.autopilot"): Promise<Out> {
  const a = await requireActor("business.read_own", { signIn: "/sign-in" });
  if (!can(a, "sales.workspace", { tenantId: a.tenantId })) return { ok: false, error: "Only salespeople and the owner can do this." };
  const no = part && partRefusal(a, part);
  if (no) return { ok: false, error: no };
  const r = await fn(a, await requestMeta());
  revalidatePath("/sales", "layout");
  if (!r.ok) return r;
  return { ok: true, message: r.message, data: r.data && typeof r.data === "object" ? (r.data as Record<string, unknown>) : {} };
}

/** Approves a draft and sends it (or applies the stage change / reassignment). An edited subject or body is used as written. */
export async function approveDraft(i: { suggestionId: string; subject?: string; body?: string }) { return act((a, m) => AP.approve(a, m, i)); }
/** Approves the selected drafts one by one (up to 50). */
export async function approveDrafts(i: { ids: string[] }) { return act((a, m) => AP.approveMany(a, m, i)); }
/** Saves an edit to a draft without sending it. */
export async function editDraft(i: { suggestionId: string; subject?: string; body?: string }) { return act((a, m) => AP.edit(a, m, i)); }
/** Throws a draft away; nothing is sent. */
export async function rejectDraft(i: { suggestionId: string }) { return act((a, m) => AP.reject(a, m, i)); }
/** Owner: pauses or resumes Autopilot for the business. */
export async function setPaused(i: { paused: boolean }) { return act((a, m) => AP.setPaused(a, m, i), null); }
/** Owner sets the company ceiling; a salesperson picks their own level under it. */
export async function setAutonomy(i: { action: string; level: AP.Level }) { return act((a, m) => AP.setAutonomy(a, m, i)); }
/** Owner: daily limits, send window and the rules that can be switched. */
export async function saveGuardrails(i: { limits?: Record<string, number>; rules?: Record<string, boolean> }) { return act((a, m) => AP.saveGuardrails(a, m, i)); }
/** Owner: saves the dialog's settings as a preset for the whole team. */
export async function saveTeamPreset(i: { label: string; touches: number; gap: number; tone: string; channel: string; length: string; steps?: string[] }) {
  return act((a, m) => AP.saveTeamPreset(a, m, i as Parameters<typeof AP.saveTeamPreset>[2]));
}
/** This person's daily digest choices. */
export async function saveDigest(i: { email: boolean; drafts: boolean }) { return act((a, m) => AP.saveDigest(a, m, i)); }
/** Starts an automatic follow-up on a lead; the first message is drafted into the approval queue. */
export async function startAutoFollowUp(i: { leadId: string; preset: string; label: string; touches: number; gap: number; tone: string; channel: string; length: string }) {
  return act((a, m) => AP.startAutoFollowUp(a, m, i as Parameters<typeof AP.startAutoFollowUp>[2]));
}
/** Stops the automatic follow-up running on a lead. */
export async function stopAutoFollowUp(i: { leadId: string }) { return act((a, m) => AP.stopAutoFollowUp(a, m, i), null); }
