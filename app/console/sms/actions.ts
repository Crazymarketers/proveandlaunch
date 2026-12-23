/**
 * Server actions for the console's SMS gateway screens. Each one checks platform.sms.manage on the server
 * (requireActor) before the messaging action runs; the action checks again and writes its audit entry in the same
 * transaction. Results never carry a partner password: it is set here and never read back.
 */
"use server";
import { revalidatePath } from "next/cache";
import { ZodError } from "zod";
import * as M from "@/products/messaging/messaging";
import { requireActor, requestMeta } from "@/shared/security/request-context";

type Cmd<R> = (actor: Awaited<ReturnType<typeof requireActor>>, meta: M.Meta, input: unknown) => Promise<M.Result<R>>;
async function act<R>(cmd: Cmd<R>, input: unknown): Promise<M.Result<R>> {
  const actor = await requireActor("platform.sms.manage");
  const r = await cmd(actor, await requestMeta(), input);
  revalidatePath("/console/sms", "layout");
  return r;
}

/** Adds or changes a partner (never its password). */
export async function savePartner(i: unknown) { return act(M.savePartner, i); }
/** Sets a partner's SMPP password; shown nowhere afterwards. */
export async function setPartnerPassword(i: unknown) { return act(M.setPartnerPassword, i); }
/** Records what a partner charges us per part from a date. */
export async function publishPartnerPrice(i: unknown) { return act(M.publishPartnerPrice, i); }
/** Sets a route's ordered partners, their markups and the sender names it carries. */
export async function saveRoute(i: unknown) { return act(M.saveRoute, i); }
/** Sets what one credit is worth. */
export async function setCreditValue(i: unknown) { return act(M.setCreditValue, i); }
/** Publishes a dated exchange rate. */
export async function publishFxRate(i: unknown) { return act(M.publishFxRate, i); }
/** Approves or refuses a sender name request. */
export async function decideSenderId(i: unknown) { return act(M.decideSenderId, i); }
/** Allows or stops transactional messages from an approved sender name. */
export async function setSenderTransactional(i: unknown) { return act(M.setSenderTransactional, i); }
/** Turns transactional messages on or off for one business. */
export async function setBusinessTransactional(i: unknown) { return act(M.setBusinessTransactional, i); }
/** Switches SMS features off or on for one business (migration 0098). */
export async function setBusinessFeatures(i: unknown) { return act(M.setBusinessFeatures, i); }
/** Sets one country's promotion hours (migration 0108). */
export async function setPromoHours(i: unknown) { return act(M.setPromoHours, i); }
/** Blocks or opens a country for all texts (migration 0108). */
export async function setCountryBlocked(i: unknown) { return act(M.setCountryBlocked, i); }
/** Turns answers to HELP and STOP on or off for everyone and sets their daily total (migration 0109). */
export async function setAutoReplySettings(i: unknown) { return act(M.setAutoReplySettings, i); }
/** Changes the countries every business may send to and the traffic spike rule (migration 0114). */
export async function setTrafficGuard(i: unknown) { return act(M.setTrafficGuard, i); }
/** Opens or closes a country for one business (migration 0114). */
export async function setBusinessCountry(i: unknown) { return act(M.setBusinessCountry, i); }
/** Records one network's answer about a sender name (migration 0116, IND-024 G11). */
export async function setSenderNetwork(i: unknown) { return act(M.setSenderNetwork, i); }
/** Saves a sender name's letter of authorisation date and registry reference (migration 0116). */
export async function setSenderRegistry(i: unknown) { return act(M.setSenderRegistry, i); }
/** Sets whether people can text back in a country. */
export async function setCountryReplies(i: unknown) { return act(M.setCountryReplies, i); }

/** Each partner's buying price, markup and sell price on the route a message would take (read only). */
export async function routePrices(i: unknown): Promise<M.Result<Awaited<ReturnType<typeof M.routePrices>>>> {
  const actor = await requireActor("platform.sms.manage");
  try { return { ok: true, message: "", data: await M.routePrices(actor, i) }; }
  catch (e) {
    if (e instanceof ZodError) return { ok: false, error: "Pick a country, one network and one type of message to see the prices." };
    throw e;
  }
}

// ---------- Queues & speed, SMPP & HTTP (owner, 20 Dec 2026: "routing option, queuing option ... both for SMPP and HTTP") ----------

/** Pauses, resumes or stops any business's campaign, with a reason the business is told. */
export async function platformCampaignState(i: unknown) { return act(M.platformCampaignState, i); }
/** Sets or lifts the super admin's speed ceiling on one campaign. */
export async function setCampaignCap(i: unknown) { return act(M.setCampaignCap, i); }
/** Sets one business's campaign limits (speed, running at once, drafts, numbers waiting). */
export async function setCampaignLimits(i: unknown) { return act(M.setCampaignLimits, i); }
/** Turns the one re-send of quiet OTP and transactional messages on or off, with its hourly cap. */
export async function setResendSettings(i: unknown) { return act(M.setResendSettings, i); }
/** Sets when a failing route raises an alert. */
export async function setFailureAlertSettings(i: unknown) { return act(M.setFailureAlertSettings, i); }
/** Sets the quality bar that moves a weak partner to the back of its routes. */
export async function setDemotionSettings(i: unknown) { return act(M.setDemotionSettings, i); }
/** Changes an SMPP login's addresses, speed, connections, message types or status. */
export async function updateSmppLogin(i: unknown) { return act(M.updateSmppLogin, i); }
/** Revokes any business's API key, or sets its speed and message types. */
export async function changeApiKey(i: unknown) { return act(M.changeApiKey, i); }

// ---------- Unreachable numbers (owner, 20 Dec 2026: numbers that never receive texts are never submitted) ----------

/** Blocks numbers pasted one per line, for every business checked against the list. */
export async function blockNumbers(i: unknown) { return act(M.blockNumbers, i); }
/** Unblocks one number (its learned failures stay). */
export async function unblockNumber(i: unknown) { return act(M.unblockNumber, i); }
/** Forgets one number's learned failures, so texts to it go out again. */
export async function forgetNumber(i: unknown) { return act(M.forgetNumber, i); }
/** Turns the check on or off for a business, with skipped texts charged or free. */
export async function setBusinessReach(i: unknown) { return act(M.setBusinessReach, i); }
/** Changes when a number counts as unreachable. */
export async function setReachRules(i: unknown) { return act(M.setReachRules, i); }
/** Adds a spam, refused or held word to the super admin's list. */
export async function addWordRule(i: unknown) { return act(M.addWordRule, i); }
/** Takes a word off the list. */
export async function removeWordRule(i: unknown) { return act(M.removeWordRule, i); }

// Banners and alert levels (BetaSMS spec phase 4a, migration 0099).
/** Posts a banner for every business with SMS, or chosen ones. */
export async function saveBanner(i: unknown) { return act(M.saveBanner, i); }
/** Takes a banner down now. */
export async function endBanner(i: unknown) { return act(M.endBanner, i); }
/** Sets our alert levels: big campaign, big day, standard low balance. */
export async function setNoticeSettings(i: unknown) { return act(M.setNoticeSettings, i); }
/** Answers a business's support conversation (and closes it when asked); the opener gets a notice (0100). */
export async function answerSupport(i: unknown) { return act(M.answerTicket, i); }
/** Sets the voice SMS price per 30 seconds for a calling code (migration 0101). */
export async function saveVoicePrice(i: unknown) { return act(M.saveVoicePrice, i); }
/** Removes a voice SMS price. */
export async function deleteVoicePrice(i: unknown) { return act(M.deleteVoicePrice, i); }
/** Sets the price per email newsletter email (migration 0102). */
export async function setEmailPrice(i: unknown) { return act(M.setEmailPrice, i); }
/** Approves or refuses a business's From address. */
export async function decideEmailSender(i: unknown) { return act(M.decideEmailSender, i); }
/** Lifts a business's newsletter pause for spam complaints, with a reason (migration 0118). */
export async function liftEmailPause(i: unknown) { return act(M.liftEmailPause, i); }
/** Adds or changes an airtime or bills product (migration 0103). */
export async function saveBillProduct(i: unknown) { return act(M.saveBillProduct, i); }
/** Lets a business buy airtime and bills, or stops it (off unless switched on). */
export async function setBillBusiness(i: unknown) { return act(M.setBillBusiness, i); }
/** Sets the daily bills limit, the code threshold and settling days (with the person's code). */
export async function setBillSettings(i: unknown) { return act(M.setBillSettings, i); }
/** Decides an unclear airtime or bills order: delivered, or refunded (with the person's code). */
export async function resolveBillOrder(i: unknown) { return act(M.resolveBillOrder, i); }

// ---------- USSD menus (BetaSMS spec phase 5d, migration 0104) ----------

/** Sets the price per USSD session. */
export async function setUssdPrice(i: unknown) { return act(M.setUssdPrice, i); }
/** Adds a USSD code we hold with the networks. */
export async function addUssdCode(i: unknown) { return act(M.addUssdCode, i); }
/** Gives a code to a business's menu, or takes it back (dials stop at once). */
export async function assignUssdCode(i: unknown) { return act(M.assignUssdCode, i); }
/** Removes a code nobody holds. */
export async function removeUssdCode(i: unknown) { return act(M.removeUssdCode, i); }

/** Adds one of our SIMs as a test handset; returns its key once (migration 0119, IND-024 G9). */
export async function addTestHandset(i: unknown) { return act(M.addTestHandset, i); }
/** Switches a test handset on or off, or gives it a new key (shown once). */
export async function changeTestHandset(i: unknown) { return act(M.changeTestHandset, i); }
/** Sets how often test texts go, the daily cap, the wait and the fake-report alert level. */
export async function setProbeSettings(i: unknown) { return act(M.setProbeSettings, i); }
/** Switches number lookups on or off and sets their countries, daily cap and how long answers are kept. */
export async function setLookupSettings(i: unknown) { return act(M.setLookupSettings, i); }
