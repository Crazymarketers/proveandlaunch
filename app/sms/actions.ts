"use server";
import { revalidatePath } from "next/cache";
import * as M from "@/modules/messaging";
import { ForbiddenError, type Permission } from "@/modules/identity/permissions";
import { requireActor, requestMeta } from "@/shared/security/request-context";

/**
 * Server actions for the Marketing department's SMS screens. Each checks the SMS permission for the caller's own
 * business on the server (sms.send to send, sms.manage for keys, the webhook and sender name requests); the messaging
 * action checks again inside the business's row-level security and audits in the same transaction. A key or secret
 * comes back once, in this answer only, and is never stored readable.
 */
type Out<T = unknown> = M.Result<T>;
async function act<T>(perm: Permission, fn: (a: Awaited<ReturnType<typeof requireActor>>, m: M.Meta) => Promise<M.Result<T>>, write = true): Promise<Out<T>> {
  const a = await requireActor(perm, { signIn: "/sign-in" });
  try {
    const r = await fn(a, await requestMeta());
    // Only a write that went through changes what the pages show; refreshing after a read or a refusal would rerun
    // every SMS page's reads for nothing (finding S-184).
    if (write && r.ok) revalidatePath("/sms", "layout");
    return r;
  } catch (e) {
    if (e instanceof ForbiddenError) return { ok: false, error: "Your role can’t do this." };
    throw e;
  }
}

/** Makes a draft campaign. */
export async function createCampaign(i: unknown) { return act("sms.send", (a, m) => M.createCampaign(a, m, i)); }
/** Adds up to 50,000 numbers to a draft (consent confirmed; opted-out people left out). */
export async function addCampaignNumbers(i: unknown) { return act("sms.send", (a, m) => M.addCampaignNumbers(a, m, i)); }
/** The per-network count and cost before Send. */
export async function campaignBreakdown(i: unknown) { return act("sms.send", (a) => M.campaignBreakdown(a, i), false); }
/** Starts a draft now or at a set time. */
export async function startCampaign(i: unknown) { return act("sms.send", (a, m) => M.startCampaign(a, m, i)); }
/** Pauses, resumes or stops a campaign. */
export async function setCampaignState(i: unknown) { return act("sms.send", (a, m) => M.setCampaignState(a, m, i)); }
/** Whether "Reply STOP" can work for this sender in this country. */
export async function replyOption(i: { country: string; sender: string }): Promise<Out<"yes" | "country" | "sender" | "number">> {
  return act("sms.send", async (a) => ({ ok: true, message: "", data: await M.replyOption(a, i) }), false);
}
/** Asks for a sender name. */
export async function requestSenderId(i: unknown) { return act("sms.manage", (a, m) => M.requestSenderId(a, m, i)); }
/** Makes an API key (shown once). */
export async function createApiKey(i: unknown) { return act("sms.manage", (a, m) => M.createApiKey(a, m, i)); }
/** Revokes an API key for good. */
export async function revokeApiKey(i: unknown) { return act("sms.manage", (a, m) => M.revokeApiKey(a, m, i)); }
/** Sets or clears the delivery report webhook (a new secret is shown once). */
export async function setWebhook(i: unknown) { return act("sms.manage", (a, m) => M.setWebhook(a, m, i)); }
/** Rotates the webhook signing secret (shown once). */
export async function rotateWebhookSecret() { return act("sms.manage", (a, m) => M.rotateWebhookSecret(a, m)); }
/** Sets one staff member's SMS allowance (owner only, never their own). */
export async function setAllowance(i: unknown) { return act("sms.allocate", (a, m) => M.setAllowance(a, m, i)); }
