"use server";
/**
 * Ads page server actions: launch an approved ad, stop it, and report its real results (typed or pasted).
 * Permissions are checked here for a clear message and again in the ads module (the module's check is the one that counts).
 */

import { revalidatePath } from "next/cache";
import * as Ads from "@/modules/ads";
import { can } from "@/modules/identity/permissions";
import { requireActor, requestMeta } from "@/shared/security/request-context";

/** What every ads action returns to its form. */
export type AdsOut = { ok: true; message: string; trackedUrl?: string } | { ok: false; error: string; field?: string };

async function me(perm: "ads.launch" | "ads.report") {
  const actor = await requireActor("business.read_own", { signIn: "/sign-in" });
  return { actor, allowed: can(actor, perm, { tenantId: actor.tenantId }) };
}
const done = (r: { ok: true; message: string } | { ok: false; error: string; field?: string }, extra: Partial<AdsOut> = {}): AdsOut => {
  if (!r.ok) return r;
  revalidatePath("/marketing/ads");
  revalidatePath("/marketing/learning");
  return { ok: true, message: r.message, ...extra } as AdsOut;
};

/** Records that an approved ad is live on a channel and returns its tracked link (ads.launch: owner or marketing lead). */
export async function launchAd(input: { draftId: string; channel: string; landingUrl: string; dailyBudget: string; startedOn: string }): Promise<AdsOut> {
  const { actor, allowed } = await me("ads.launch");
  if (!allowed) return { ok: false, error: "Only a marketing lead or the owner can record a launch." };
  const r = await Ads.launchDraft(actor, await requestMeta(), input);
  return done(r, r.ok ? { trackedUrl: r.data.trackedUrl } : {});
}

/** Marks a live ad as stopped today (ads.launch). */
export async function stopAd(launchId: string): Promise<AdsOut> {
  const { actor, allowed } = await me("ads.launch");
  if (!allowed) return { ok: false, error: "Only a marketing lead or the owner can stop an ad." };
  return done(await Ads.stopLaunch(actor, await requestMeta(), launchId));
}

/** Saves one period's results (ads.report: owner and the marketing department). */
export async function reportAd(input: Ads.ResultInput): Promise<AdsOut> {
  const { actor, allowed } = await me("ads.report");
  if (!allowed) return { ok: false, error: "Your role can’t report ad results." };
  return done(await Ads.reportResults(actor, await requestMeta(), input));
}

/** Saves many rows pasted from the ad platform's export (ads.report). */
export async function pasteAd(input: { launchId: string; text: string }): Promise<AdsOut> {
  const { actor, allowed } = await me("ads.report");
  if (!allowed) return { ok: false, error: "Your role can’t report ad results." };
  return done(await Ads.reportPasted(actor, await requestMeta(), input));
}
