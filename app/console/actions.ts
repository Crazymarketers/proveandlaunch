/**
 * Server actions for the console. Each one checks the permission on the server (requireActor) before
 * the command runs; the command checks again and writes the audit entry in the same transaction.
 */
"use server";
import { revalidatePath } from "next/cache";
import * as C from "@/platform/admin/commands";
import * as Ctl from "@/platform/identity/controls";
import * as Kyc from "@/platform/identity/kyc";
import * as Parts from "@/platform/identity";
import type { Permission } from "@/platform/identity/permissions";
import { cookies } from "next/headers";
import { requireActor, requestMeta } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import * as I from "@/platform/integrations";
import * as Ops from "@/platform/ops";

type Cmd<I, R extends C.Result = C.Result> = (actor: Awaited<ReturnType<typeof requireActor>>, meta: C.Meta, input: I) => Promise<R>;
function action<I, R extends C.Result = C.Result>(perm: Permission, cmd: Cmd<I, R>) {
  return async (input: I): Promise<R> => {
    const actor = await requireActor(perm);
    const r = await cmd(actor, await requestMeta(), input);
    revalidatePath("/console", "layout");
    return r;
  };
}

/** Turns a product (Prove, Launch, Run) on or off for a business. See C.setProduct. */
export async function setProduct(i: Parameters<typeof C.setProduct>[2]) { return action("business.manage_all", C.setProduct)(i); }
/** Releases a part to everyone, marks it Soon or hides it. See Parts.setRelease. */
export async function setRelease(i: unknown) { return action("business.manage_all", Parts.setRelease)(i); }
/** Saves which parts one business (and, for a reseller, its customers) doesn't get. See Parts.setBusinessParts. */
export async function setBusinessParts(i: unknown) { return action("business.manage_all", Parts.setBusinessParts)(i); }
/** Approves or declines a business's request for another product. */
export async function decideProductRequest(i: Parameters<typeof C.decideProductRequest>[2]) { return action("business.manage_all", C.decideProductRequest)(i); }
/** Sets the industry and result a business works towards with Run. */
export async function setRunIntake(i: Parameters<typeof C.setRunIntake>[2]) { return action("business.manage_all", C.setRunIntake)(i); }
/** Sets or clears a business's own web address for its branded app (starts pending). */
export async function setCustomDomain(i: Parameters<typeof C.setCustomDomain>[2]) { return action("business.manage_all", C.setCustomDomain)(i); }
/** Marks a business's own web address live once DNS and the certificate are verified, or back to pending. */
export async function setCustomDomainLive(i: Parameters<typeof C.setCustomDomainLive>[2]) { return action("business.manage_all", C.setCustomDomainLive)(i); }
/** Shows or hides the Powered by line in one business's branded app. */
export async function setPoweredBy(i: Parameters<typeof C.setPoweredBy>[2]) { return action("business.manage_all", C.setPoweredBy)(i); }
/** Suspends a business or lifts the suspension (reason required). */
export async function setSuspended(i: Parameters<typeof C.setSuspended>[2]) { return action("business.manage_all", C.setSuspended)(i); }
/** Starts deleting a business (name typed to confirm; can be restored until the date). */
export async function startDeletion(i: Parameters<typeof C.startDeletion>[2]) { return action("business.manage_all", C.startDeletion)(i); }
/** Restores a business that is waiting to be deleted. */
export async function restoreBusiness(i: Parameters<typeof C.restoreBusiness>[2]) { return action("business.manage_all", C.restoreBusiness)(i); }
/** Moves a business to another published plan. */
export async function changePlan(i: Parameters<typeof C.changePlan>[2]) { return action("business.manage_all", C.changePlan)(i); }
/** Sets how many seats a business pays for (never below the seats in use). */
export async function setSeats(i: Parameters<typeof C.setSeats>[2]) { return action("business.manage_all", C.setSeats)(i); }
/** Adds or takes away a business's credits as a ledger line with a reason. */
export async function adjustCredits(i: Parameters<typeof C.adjustCredits>[2]) { return action("business.manage_all", C.adjustCredits)(i); }
/** Approves, refuses or cancels a console credit that waits for a second person (maker-checker). */
export async function decideCreditRequest(i: Parameters<typeof C.decideCreditRequest>[2]) { return action("business.manage_all", C.decideCreditRequest)(i); }
/** Saves the wallet settings: top-up limits, referral share and cap, second-approval amount. */
export async function saveWalletSettings(i: Parameters<typeof C.saveWalletSettings>[2]) { return action("business.manage_all", C.saveWalletSettings)(i); }
/** A second person approves, refuses or cancels a wallet settings change that loosens a limit (S-253). */
export async function decideSettingsRequest(i: Parameters<typeof C.decideSettingsRequest>[2]) { return action("business.manage_all", C.decideSettingsRequest)(i); }
/** Marks a paid top-up reversed and takes its credits and referral reward back (S-251). */
export async function reverseTopup(i: Parameters<typeof C.reverseTopup>[2]) { return action("business.manage_all", C.reverseTopup)(i); }
/** Adds a promo code. */
export async function createPromo(i: Parameters<typeof C.createPromo>[2]) { return action("business.manage_all", C.createPromo)(i); }
/** Switches a promo code on or off. */
export async function setPromoActive(i: Parameters<typeof C.setPromoActive>[2]) { return action("business.manage_all", C.setPromoActive)(i); }
/** Undoes a credit change with the reverse ledger line. */
export async function reverseCredits(i: Parameters<typeof C.reverseCredits>[2]) { return action("business.manage_all", C.reverseCredits)(i); }
/** Creates a login for someone in a business, owners included, with a temporary password shown once. */
export async function createBusinessLogin(i: Parameters<typeof C.createBusinessLogin>[2]) { return action("business.manage_all", C.createBusinessLogin)(i); }
/** Creates another platform staff (super admin) login. Full admins only (platform.staff.manage, finding S-273). */
export async function createStaffLogin(i: Parameters<typeof C.createStaffLogin>[2]) { return action("platform.staff.manage", C.createStaffLogin)(i); }
/** Makes another person a business's owner (only platform staff assign owners). */
export async function changeOwner(i: Parameters<typeof C.changeOwner>[2]) { return action("business.manage_all", C.changeOwner)(i); }
/** Creates a business and its owner from the console. */
export async function createBusiness(i: Parameters<typeof C.createBusiness>[2]) { return action("business.manage_all", C.createBusiness)(i); }
/** Publishes a new price book version (plans.manage). */
export async function publishPrices(i: Parameters<typeof C.publishPrices>[2]) { return action("plans.manage", C.publishPrices)(i); }
/** Pauses or resumes a provider for every business. */
export async function setProviderPaused(i: Parameters<typeof C.setProviderPaused>[2]) { return action("integrations.manage", C.setProviderPaused)(i); }
/** Issues a new provider key; the old one keeps working for 24 hours. */
export async function rotateKey(i: Parameters<typeof C.rotateKey>[2]) { return action("integrations.manage", C.rotateKey)(i); }
/** Revokes the provider key in use, or brings it back. */
export async function setKeyRevoked(i: Parameters<typeof C.setKeyRevoked>[2]) { return action("integrations.manage", C.setKeyRevoked)(i); }
/** Saves the research engines' AI model address, model names and key. */
export async function setResearchModel(i: Parameters<typeof C.setResearchModel>[2]) { return action("integrations.manage", C.setResearchModel)(i); }
/** The models the research AI provider offers, for the card's pickers. Read-only: nothing is saved. */
export async function researchModelOptions(i: Parameters<typeof C.researchModelOptions>[2]) { return action("integrations.manage", C.researchModelOptions)(i); }
/** Connects or replaces a provider's key after checking it with the provider; the key is never returned or logged. */
export async function setProviderKey(i: Parameters<typeof C.setProviderKey>[2]) { return action("integrations.manage", C.setProviderKey)(i); }
/** Checks a pasted key with the provider without saving it, or re-checks the saved key when no secret is given. */
export async function checkProviderKey(i: Parameters<typeof C.checkKey>[2]) { return action("integrations.manage", C.checkKey)(i); }
/**
 * Starts "Sign in with <partner>": remembers the attempt (state, PKCE verifier, reason) in an encrypted HttpOnly cookie
 * and returns the partner's sign-in address for the browser to open. A server action, so Next's origin check guards it
 * and the reason travels in the request body, not in a URL.
 */
export async function beginPartnerSignIn(i: { key: string; reason: string }): Promise<C.Result> {
  const actor = await requireActor("integrations.manage");
  try {
    const { url, cookie } = I.startPlatformSignIn(actor, String(i?.key ?? "").slice(0, 80), String(i?.reason ?? ""));
    (await cookies()).set(I.CONSOLE_OAUTH_COOKIE, cookie, { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: I.SIGN_IN_TTL_MS / 1000 });
    return { ok: true, message: "Opening the sign-in page…", data: { url } };
  } catch (e) {
    if (e instanceof Error && e.name === "ZodError") return { ok: false, error: "Add a short reason. It’s saved in the audit log." };
    return { ok: false, error: e instanceof I.ProviderError ? `Sign-in isn’t ready: ${e.message}.` : "That didn’t go through. Try again." };
  }
}
/** Signs the platform out of a partner (ends the grant, wipes the tokens). Audited with the reason. */
export async function signOutPartner(i: { key: string; reason: string }): Promise<C.Result> {
  const actor = await requireActor("integrations.manage");
  const r = await I.signOutPlatform(actor, await requestMeta(), String(i?.key ?? "").slice(0, 80), String(i?.reason ?? ""));
  revalidatePath("/console", "layout");
  return r;
}
/** Asks the partner to renew the platform's sign-in now and records the answer (the sign-in's red/green). */
export async function checkPartnerSignIn(i: { key: string }): Promise<C.Result> {
  const actor = await requireActor("integrations.manage");
  const r = await I.checkPlatformSignIn(actor, await requestMeta(), String(i?.key ?? "").slice(0, 80));
  revalidatePath("/console", "layout");
  return r;
}
/** Checks a provider's key now and refreshes its balance and rate-limit use. */
export async function syncProviderNow(i: Parameters<typeof C.syncProviderNow>[2]) { return action("integrations.manage", C.syncProviderNow)(i); }
/** Sets the most the platform may spend with a provider each month. */
export async function setSpendCap(i: Parameters<typeof C.setSpendCap>[2]) { return action("integrations.manage", C.setSpendCap)(i); }
/** Saves the signing secret for platform email delivery events. */
export async function setMailWebhookSecret(i: Parameters<typeof C.setMailWebhookSecret>[2]) { return action("integrations.manage", C.setMailWebhookSecret)(i); }
/** Re-sends failed webhook deliveries. */
export async function resendDeliveries(i: Parameters<typeof C.resendDeliveries>[2]) { return action("integrations.manage", C.resendDeliveries)(i); }
/** Puts failed background jobs back in the queue. */
export async function retryJobs(i: Parameters<typeof C.retryJobs>[2]) { return action("integrations.manage", C.retryJobs)(i); }
/** Pauses or resumes a background queue. */
export async function setQueuePaused(i: Parameters<typeof C.setQueuePaused>[2]) { return action("integrations.manage", C.setQueuePaused)(i); }
/** Changes one business's provider routing (undo available for 8 seconds). */
export async function changeRouting(i: Parameters<typeof C.changeRouting>[2]) { return action("integrations.manage", C.changeRouting)(i); }
/** Changes the platform default routing that every business follows unless it has its own choice. */
export async function setDefaultRouting(i: Parameters<typeof C.setDefaultRouting>[2]) { return action("integrations.manage", C.setDefaultRouting)(i); }
/** Clears every business's own data routing so all follow the platform default (calling stays per business). */
export async function applyDefaultRouting(i: Parameters<typeof C.applyDefaultRouting>[2]) { return action("integrations.manage", C.applyDefaultRouting)(i); }
/** Turns a routing switch (failover, weekly rebalance) on or off. */
export async function setRoutingRule(i: Parameters<typeof C.setRoutingRule>[2]) { return action("integrations.manage", C.setRoutingRule)(i); }
/** Asks a business's owner for support access to its data. */
export async function requestAccess(i: Parameters<typeof C.requestAccess>[2]) { return action("business.manage_all", C.requestAccess)(i); }
/** Moves a support access request to its next allowed step. */
export async function updateAccess(i: Parameters<typeof C.updateAccess>[2]) { return action("business.manage_all", C.updateAccess)(i); }
/** Changes a security alert's status (open, investigating, closed). */
export async function setAlertStatus(i: Parameters<typeof C.setAlertStatus>[2]) { return action("platform.security", C.setAlertStatus)(i); }
/** Signs a person out of every session from a security alert. */
export async function signOutPerson(i: Parameters<typeof C.signOutPerson>[2]) { return action("platform.security", C.signOutPerson)(i); }
/** Adds a written update to an incident. */
export async function postIncidentUpdate(i: Parameters<typeof C.postIncidentUpdate>[2]) { return action("platform.security", C.postIncidentUpdate)(i); }
/** Chooses whether businesses are told about an incident's updates. */
export async function setIncidentNotify(i: Parameters<typeof C.setIncidentNotify>[2]) { return action("platform.security", C.setIncidentNotify)(i); }
/** Moves an incident to its next stage. */
export async function advanceIncident(i: Parameters<typeof C.advanceIncident>[2]) { return action("platform.security", C.advanceIncident)(i); }
/** Stops automatic fixing for one problem (with a reason) or hands it back to the fixer. Audited. */
export async function setProblemStatus(i: Parameters<typeof Ops.setProblemStatus>[2]) { return action("platform.security", Ops.setProblemStatus)(i); }
/** Exports the audit log as CSV, built on the server from the filter (audit.read_all), and audits the export itself. */
export async function exportAudit(i: Parameters<typeof C.exportAudit>[2]) { return action("audit.read_all", C.exportAudit)(i); }

/** Lends (or withdraws) the platform's email sequence account to one business, optionally limited to one of its clients. Audited. */
export async function setPlatformSequences(i: { tenantId: string; providerKey: string; on: boolean; clientId?: string }): Promise<C.Result> {
  const actor = await requireActor("integrations.manage");
  if (typeof i?.tenantId !== "string" || !/^[0-9a-f-]{36}$/i.test(i.tenantId)) return { ok: false, error: "That business no longer exists." };
  try {
    await withPlatform({ userId: actor.userId }, (q) => i.on
      ? I.outreach.lendPlatformAccount(q, actor, { tenantId: i.tenantId, providerKey: String(i.providerKey ?? ""), clientId: i.clientId ?? null })
      : I.outreach.withdrawPlatformAccount(q, actor, { tenantId: i.tenantId }));
  } catch (e) {
    const m = e instanceof Error ? e.message : "";
    return { ok: false, error: /client id|platform account/.test(m) ? m : "That didn’t go through. Nothing was changed. Try again." };
  }
  revalidatePath("/console", "layout");
  return { ok: true, message: i.on ? "The business can use the platform’s sequence account now." : "The platform’s sequence account is no longer lent to this business." };
}

// Integrations → Calling and texting: the voice account's webhook key, the national Do Not Call list, and businesses'
// carrier texting registrations. Submitting a registration costs the platform money, so it needs the business's name typed.
async function calling(fn: (actor: Awaited<ReturnType<typeof requireActor>>) => Promise<string>): Promise<C.Result> {
  const actor = await requireActor("integrations.manage");
  try {
    const message = await fn(actor);
    revalidatePath("/console", "layout");
    return { ok: true, message };
  } catch (e) {
    if (e instanceof I.TelephonyRefused) return { ok: false, error: /[.!?]$/.test(e.message) ? e.message : `${e.message}.` };
    if (e instanceof I.ProviderUnavailable || e instanceof I.ProviderError) return { ok: false, error: "The voice provider turned that down or didn’t answer. Nothing was charged. Check the error log and try again." };
    console.error(`[console calling] ${e instanceof Error ? e.message.slice(0, 200) : "unknown error"}`);
    return { ok: false, error: "That didn’t go through. Nothing was changed. Try again." };
  }
}
/**
 * Saves the voice provider's Ed25519 webhook public key, so only call and text events signed with it are accepted.
 * The format is checked first so a pasted secret or wrong value is refused.
 */
export async function setCallingWebhookKey(i: { publicKey: string }) {
  return calling(async (a) => {
    const k = String(i?.publicKey ?? "").trim();
    // An Ed25519 public key, base64: 32 bytes.
    if (!/^[A-Za-z0-9+/]{43}=$/.test(k)) throw new I.TelephonyRefused("Paste the public key from the voice provider’s portal (44 characters ending in =)");
    await withPlatform({ userId: a.userId }, (q) => I.setWebhookSecret(q, a, "Telnyx", k));
    return "Webhook key saved. Only events signed with it are accepted.";
  });
}
/** Imports Do Not Call numbers (by area code or a pasted list) so calls to them are refused before dialling. */
export async function importDoNotCall(i: { areaCodes: string; numbers: string; source: string }) {
  return calling(async (a) => {
    const r = await withPlatform({ userId: a.userId }, (q) => I.calling.importDnc(q, a, { areaCodes: String(i?.areaCodes ?? "").split(/[\s,;]+/), numbers: String(i?.numbers ?? ""), source: String(i?.source ?? "") }));
    return `Do Not Call list updated: ${r.added.toLocaleString("en-US")} numbers in, ${r.removed.toLocaleString("en-US")} old entries replaced.`;
  });
}
/**
 * Submits a business's texting (10DLC) registration to the carriers. The legal name must be typed exactly, because a
 * wrong submission can take days to undo.
 */
export async function submitTextingRegistration(i: { tenantId: string; typed: string }) {
  return calling(async (a) => {
    const tenantId = String(i?.tenantId ?? "");
    if (!/^[0-9a-f-]{36}$/i.test(tenantId)) throw new I.TelephonyRefused("That business no longer exists");
    await withPlatform({ userId: a.userId }, async (q) => {
      const reg = (await I.calling.listRegistrations(q, a)).find((r) => r.tenantId === tenantId);
      if (!reg) throw new I.TelephonyRefused("This business hasn’t filled in its registration yet");
      if (String(i?.typed ?? "").trim() !== reg.summary.legalName) throw new I.TelephonyRefused(`Type “${reg.summary.legalName}” exactly to submit`);
      await I.calling.submitRegistration(q, a, tenantId);
    });
    return "Submitted to the carriers. Approval usually takes a few days; we check every 30 minutes.";
  });
}
/** Makes a business a reseller or changes one. See C.saveReseller. */
export async function saveReseller(i: Parameters<typeof C.saveReseller>[2]) { return action("business.manage_all", C.saveReseller)(i); }
/** Puts a business under a reseller. See C.addResellerCustomer. */
export async function addResellerCustomer(i: Parameters<typeof C.addResellerCustomer>[2]) { return action("business.manage_all", C.addResellerCustomer)(i); }
/** Takes a business out from under its reseller. See C.removeResellerCustomer. */
export async function removeResellerCustomer(i: Parameters<typeof C.removeResellerCustomer>[2]) { return action("business.manage_all", C.removeResellerCustomer)(i); }
/** Replaces the monthly reseller fee bands. See C.saveResellerFees. */
export async function saveResellerFees(i: Parameters<typeof C.saveResellerFees>[2]) { return action("business.manage_all", C.saveResellerFees)(i); }

// ---------- Business controls (BetaSMS spec phase 3b, migration 0098) ----------

/** Saves the platform's sign-out times (needs the person's code). See Ctl.saveSessionSettings. */
export async function saveSessionSettings(i: unknown) { return action("business.manage_all", Ctl.saveSessionSettings)(i); }
/** Makes or changes a staff role (full admins, with a code). See Ctl.saveStaffRole. */
export async function saveStaffRole(i: unknown) { return action("platform.staff.manage", Ctl.saveStaffRole)(i); }
/** Removes a staff role nobody holds. See Ctl.deleteStaffRole. */
export async function deleteStaffRole(i: unknown) { return action("platform.staff.manage", Ctl.deleteStaffRole)(i); }
/** Gives a staff member a role, or makes them a full admin. See Ctl.setStaffRole. */
export async function setStaffRole(i: unknown) { return action("platform.staff.manage", Ctl.setStaffRole)(i); }
/** Makes or changes an ID check level. See Kyc.saveKycLevel. */
export async function saveKycLevel(i: unknown) { return action("business.manage_all", Kyc.saveKycLevel)(i); }
/** Approves or refuses a business's ID check request. See Kyc.decideKyc. */
export async function decideKyc(i: unknown) { return action("business.manage_all", Kyc.decideKyc)(i); }
