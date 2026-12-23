/**
 * Server actions for the Marketing department's SMS screens. Each checks the SMS permission for the caller's own
 * business on the server (sms.send to send, sms.manage for keys, the webhook and sender name requests); the messaging
 * action checks again inside the business's row-level security and audits in the same transaction. A key or secret
 * comes back once, in this answer only, and is never stored readable.
 */
"use server";
import { revalidatePath } from "next/cache";
import * as M from "@/products/messaging/messaging";
import * as Ctl from "@/platform/identity/controls";
import * as Kyc from "@/platform/identity/kyc";
import { ForbiddenError, type Permission } from "@/platform/identity/permissions";
import { partRefusal, type PartKey } from "@/platform/identity/parts";
import { requireActor, requestMeta } from "@/shared/security/request-context";

type Out<T = unknown> = M.Result<T>;
/**
 * Runs an SMS action. `part` is the switch it belongs to (platform/identity/parts.ts). Anything under an sms permission is
 * Messaging unless it says otherwise, so a new action is covered without anyone remembering to; null keeps support,
 * notices and allowances working while Messaging is off.
 */
async function act<T>(perm: Permission, fn: (a: Awaited<ReturnType<typeof requireActor>>, m: M.Meta) => Promise<M.Result<T>>, write = true,
  part: PartKey | null = perm.startsWith("sms.") ? "messaging" : null): Promise<Out<T>> {
  const a = await requireActor(perm, { signIn: "/sign-in" });
  const no = part && partRefusal(a, part);
  if (no) return { ok: false, error: no };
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
export async function setCampaignState(i: unknown) { return act("sms.send", (a, m) => M.setCampaignState(a, m, i), true, null); }
/** Whether "Reply STOP" can work for this sender in this country. */
export async function replyOption(i: { country: string; sender: string }): Promise<Out<"yes" | "country" | "sender" | "number">> {
  return act("sms.send", async (a) => ({ ok: true, message: "", data: await M.replyOption(a, i) }), false);
}
/** Asks for a sender name. */
export async function requestSenderId(i: unknown) { return act("sms.manage", (a, m) => M.requestSenderId(a, m, i), true, "messaging.senders"); }
/** Sets or resets one person's SMS password for the SMS API and SMPP (owner only; shown once). */
export async function setSmsPassword(i: unknown) { return act("sms.allocate", (a, m) => M.setSmsPassword(a, m, i), true, "messaging.developers"); }
/** Switches a person's SMS sign-in on or off and sets the addresses it may be used from, and whether HTTP takes any address (owner only). */
export async function setSmsSigninState(i: unknown) { return act("sms.allocate", (a, m) => M.setSmsSigninState(a, m, i), true, null); }
/** Revokes an old API key for good (keys from before 0106 are all revoked already). */
export async function revokeApiKey(i: unknown) { return act("sms.manage", (a, m) => M.revokeApiKey(a, m, i), true, null); }
/** Sets or clears the delivery report webhook (a new secret is shown once). */
export async function setWebhook(i: unknown) { return act("sms.manage", (a, m) => M.setWebhook(a, m, i), true, "messaging.developers"); }
/** Rotates the webhook signing secret (shown once). */
export async function rotateWebhookSecret() { return act("sms.manage", (a, m) => M.rotateWebhookSecret(a, m), true, "messaging.developers"); }
/** Sets one staff member's SMS allowance (owner only, never their own). */
export async function setAllowance(i: unknown) { return act("sms.allocate", (a, m) => M.setAllowance(a, m, i), true, null); }

// ---------- Address book and repeating campaigns (BetaSMS spec, Phase 1) ----------

/** Makes an address book group (where its people agreed to get texts is recorded with it). */
export async function createContactGroup(i: unknown) { return act("sms.send", (a, m) => M.createContactGroup(a, m, i), true, "messaging.contacts"); }
/** Saves up to 50,000 numbers to a group (consent confirmed). */
export async function addGroupNumbers(i: unknown) { return act("sms.send", (a, m) => M.addGroupNumbers(a, m, i), true, "messaging.contacts"); }
/** Shows when and how one number agreed to texts, across the caller's groups (migration 0116, IND-024 G12). */
export async function contactConsent(i: unknown) { return act("sms.send", (a, m) => M.contactConsent(a, m, i), false, "messaging.contacts"); }
/** Removes chosen numbers from a group. */
export async function removeGroupNumbers(i: unknown) { return act("sms.send", (a, m) => M.removeGroupNumbers(a, m, i), true, "messaging.contacts"); }
/** Makes one group per network from a group (free). */
export async function splitContactGroup(i: unknown) { return act("sms.send", (a, m) => M.splitContactGroup(a, m, i), true, "messaging.contacts"); }
/** Renames a group. */
export async function renameContactGroup(i: unknown) { return act("sms.send", (a, m) => M.renameContactGroup(a, m, i), true, "messaging.contacts"); }
/** Deletes a group (restorable for 30 days). */
export async function deleteContactGroup(i: unknown) { return act("sms.send", (a, m) => M.deleteContactGroup(a, m, i), true, "messaging.contacts"); }
/** Brings back a deleted group. */
export async function restoreContactGroup(i: unknown) { return act("sms.send", (a, m) => M.restoreContactGroup(a, m, i), true, "messaging.contacts"); }
/** Adds address book groups to a draft campaign (consent confirmed; opted-out people left out). */
export async function addGroupsToCampaign(i: unknown) { return act("sms.send", (a, m) => M.addGroupsToCampaign(a, m, i), true, "messaging.contacts"); }
/** Ends a repeating campaign's series. */
export async function stopRepeats(i: unknown) { return act("sms.send", (a, m) => M.stopRepeats(a, m, i), true, null); }

/** What a top-up would buy, with any promo (owner). */
export async function previewTopup(i: unknown) { return act("billing.manage", (a, m) => M.previewSmsTopup(a, m, i), false); }
/** Starts a top-up and returns the payment partner's page (owner). */
export async function startTopup(i: unknown) { return act("billing.manage", (a, m) => M.startSmsTopup(a, m, i), false); }
/** Checks a returned top-up with the partner and adds its credits once (owner). */
export async function confirmTopup(reference: unknown) { return act("billing.manage", (a) => M.confirmSmsTopup(a, reference)); }
/** Moves units to a customer or takes back units given (reseller owner, with an authenticator code). See M.moveCredits. */
export async function moveCredits(i: unknown) { return act("billing.manage", (a, m) => M.moveCredits(a, m, i)); }
/** Records money a customer paid for credits given on credit. See M.settleOwed. */
export async function settleOwed(i: unknown) { return act("billing.manage", (a, m) => M.settleOwed(a, m, i)); }
/** Sets how many credits one customer may owe. See M.setCustomerLimit. */
export async function setCustomerLimit(i: unknown) { return act("billing.manage", (a, m) => M.setCustomerLimit(a, m, i)); }
/** Whether a reseller's customers may also top up on the platform's page. See M.setCustomersTopUp. */
export async function setCustomersTopUp(i: unknown) { return act("billing.manage", (a, m) => M.setCustomersTopUp(a, m, i)); }
/** Adds or changes a customer price line (reseller owner, migration 0121). See M.saveResellerPrice. */
export async function saveResellerPrice(i: unknown) { return act("billing.manage", (a, m) => M.saveResellerPrice(a, m, i)); }
/** Removes a customer price line. See M.removeResellerPrice. */
export async function removeResellerPrice(i: unknown) { return act("billing.manage", (a, m) => M.removeResellerPrice(a, m, i)); }
/** Saves what a reseller's customers see: all of them, or one. See M.setCustomerParts. */
export async function setCustomerParts(i: unknown) { return act("billing.manage", (a, m) => M.setCustomerParts(a, m, i)); }
/** Sets how a reseller's customers reach it. See M.setResellerContact. */
export async function setResellerContact(i: unknown) { return act("billing.manage", (a) => M.setResellerContact(a, i)); }

// ---------- Account: sign-out time and ID checks (BetaSMS spec phase 3b, migration 0098) ----------

/** Sets how long the team may sit idle before they are signed out (owner; a longer time needs a code). */
export async function setMySignOut(i: unknown) { return act("business.settings", (a, m) => Ctl.setMySignOut(a, m, i)); }
/** Asks for an ID check level (owner). */
export async function askKycLevel(i: unknown) { return act("business.settings", (a, m) => Kyc.askKycLevel(a, m, i)); }
/** Withdraws the waiting ID check request (owner). */
export async function withdrawKyc(i: unknown) { return act("business.settings", (a, m) => Kyc.withdrawKyc(a, m, i)); }
/**
 * Adds one paper to the waiting ID check request (owner). A FormData action so the file arrives as bytes; its size and
 * type are checked again on the server from the bytes themselves.
 */
export async function addKycPaper(fd: FormData) {
  // Who is asking is checked first (act), before the form is read.
  return act("business.settings", async (a, m) => {
    const f = fd?.get?.("file");
    if (!(f instanceof File)) return { ok: false as const, error: "Choose a file.", field: "file" };
    if (f.size > Kyc.KYC_MAX_BYTES) return { ok: false as const, error: "That file is over 1.8 MB. Scan it at a lower quality or as a photo, then try again.", field: "file" };
    const bytes = new Uint8Array(await f.arrayBuffer());
    return Kyc.addKycPaper(a, m, { requestId: fd.get("requestId"), kind: fd.get("kind"), fileName: f.name, bytes });
  });
}

// Notices and the owner's alert levels (BetaSMS spec phase 4a, migration 0099).
/** Marks every notice the person can see as read. */
export async function markNoticesRead() { return act("sms.send", (a) => M.markNoticesRead(a), true, null); }
/** Saves the owner's low-balance and big-campaign levels (owner: sms.allocate). */
export async function setOwnerAlerts(i: unknown) { return act("sms.allocate", (a, m) => M.setOwnerAlerts(a, m, i), true, null); }

// ---------- Support and scheduled reports (BetaSMS spec, Phase 4b) ----------

/** Opens a conversation with support, with its first message. */
export async function openSupport(i: unknown) { return act("sms.send", (a, m) => M.openTicket(a, m, i), true, null); }
/** Writes in a conversation the person can see. */
export async function replySupport(i: unknown) { return act("sms.send", (a, m) => M.replyTicket(a, m, i), true, null); }
/** Closes a conversation: it's sorted. */
export async function closeSupport(i: unknown) { return act("sms.send", (a, m) => M.closeTicket(a, m, i), true, null); }
/** Asks for a report by email every day, week or month. */
export async function saveReportSchedule(i: unknown) { return act("sms.send", (a, m) => M.saveSchedule(a, m, i), true, "messaging.reports"); }
/** Stops a scheduled report. */
export async function deleteReportSchedule(i: unknown) { return act("sms.send", (a, m) => M.deleteSchedule(a, m, i), true, null); }

// ---------- Voice SMS (BetaSMS spec phase 5a, migration 0101) ----------

/** Saves a message a voice reads out. */
export async function saveVoiceText(i: unknown) { return act("sms.send", (a, m) => M.saveVoiceText(a, m, i), true, "messaging.voice"); }
/**
 * Saves an uploaded recording. A FormData action so the file arrives as bytes; what it is and how long it plays are
 * read again on the server from the bytes themselves, never from its name or the browser's type.
 */
export async function uploadVoiceFile(fd: FormData) {
  // Who is asking is checked first (act), before the form is read.
  return act("sms.send", async (a, m) => {
    const f = fd?.get?.("file");
    if (!(f instanceof File)) return { ok: false as const, error: "Choose a recording.", field: "file" };
    if (f.size > M.VOICE_MAX_BYTES) return { ok: false as const, error: "That recording is too long to store. Keep it under two minutes.", field: "file" };
    return M.uploadVoiceFile(a, m, { name: fd.get("name"), bytes: new Uint8Array(await f.arrayBuffer()) });
  }, true, "messaging.voice");
}
/** Deletes a saved voice message. */
export async function deleteVoiceClip(i: unknown) { return act("sms.send", (a, m) => M.deleteVoiceClip(a, m, i), true, "messaging.voice"); }
/** Makes a draft voice send with its numbers (consent confirmed; opted-out people left out). */
export async function createVoiceSend(i: unknown) { return act("sms.send", (a, m) => M.createVoiceSend(a, m, i), true, "messaging.voice"); }
/** Charges and starts a draft voice send. */
export async function startVoiceSend(i: unknown) { return act("sms.send", (a, m) => M.startVoiceSend(a, m, i), true, "messaging.voice"); }
/** Stops a draft or running voice send. */
export async function stopVoiceSend(i: unknown) { return act("sms.send", (a, m) => M.stopVoiceSend(a, m, i), true, null); }
/** A new draft to the numbers that didn't answer, were busy or failed. */
export async function resendVoice(i: unknown) { return act("sms.send", (a, m) => M.resendVoice(a, m, i), true, "messaging.voice"); }

// ---------- Email newsletters (BetaSMS spec phase 5b, migration 0102) ----------

/** Asks for a From address (SMS managers). */
export async function askEmailSender(i: unknown) { return act("sms.manage", (a, m) => M.askEmailSender(a, m, i), true, "messaging.email"); }
/** Makes a draft newsletter with its addresses (consent confirmed; unsubscribed people left out). */
export async function createNewsletter(i: unknown) { return act("sms.send", (a, m) => M.createNewsletter(a, m, i), true, "messaging.email"); }
/** A new draft with the same text and addresses ("use again"). */
export async function copyNewsletter(i: unknown) { return act("sms.send", (a, m) => M.copyNewsletter(a, m, i), true, "messaging.email"); }
/** Charges and starts a draft newsletter. */
export async function startNewsletter(i: unknown) { return act("sms.send", (a, m) => M.startNewsletter(a, m, i), true, "messaging.email"); }
/** Stops a draft or a newsletter that is sending. */
export async function stopNewsletter(i: unknown) { return act("sms.send", (a, m) => M.stopNewsletter(a, m, i), true, null); }

// ---------- Airtime and bills (BetaSMS spec phase 5c, migration 0103) ----------

/** The customer's name for a meter or smartcard number (SMS managers). */
export async function checkBillAccount(i: unknown) { return act("sms.manage", (a, m) => M.checkBillAccount(a, m, i), false, "messaging.bills"); }
/** Pays for airtime, a bundle, electricity or a TV plan in credits (SMS managers; a code above the threshold). */
export async function orderBill(i: unknown) { return act("sms.manage", (a, m) => M.orderBill(a, m, i), true, "messaging.bills"); }

// ---------- USSD menus (BetaSMS spec phase 5d, migration 0104) ----------

/** Saves a USSD menu (SMS managers). */
export async function saveUssdMenu(i: unknown) { return act("sms.manage", (a, m) => M.saveUssdMenu(a, m, i), true, "messaging.ussd"); }
/** Asks for a code, or switches a menu on or off (SMS managers). */
export async function setUssdMenuState(i: unknown) { return act("sms.manage", (a, m) => M.setUssdMenuState(a, m, i), true, "messaging.ussd"); }

// ---------- Automatic answers to HELP and STOP (migration 0109) ----------

/** Saves the business's own HELP and STOP answers (owner and marketing lead: sms.manage). */
export async function setAutoReplies(i: unknown) { return act("sms.manage", (a, m) => M.setAutoReplies(a, m, i), true, "messaging.inbox"); }
