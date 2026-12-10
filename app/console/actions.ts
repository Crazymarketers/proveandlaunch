"use server";
import { revalidatePath } from "next/cache";
import * as C from "@/modules/admin/commands";
import type { Permission } from "@/modules/identity/permissions";
import { cookies } from "next/headers";
import { requireActor, requestMeta } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import * as I from "@/modules/integrations";
import * as Ops from "@/modules/ops";

/**
 * Server actions for the console. Each one checks the permission on the server (requireActor) before
 * the command runs; the command checks again and writes the audit entry in the same transaction.
 */
type Cmd<I, R extends C.Result = C.Result> = (actor: Awaited<ReturnType<typeof requireActor>>, meta: C.Meta, input: I) => Promise<R>;
function action<I, R extends C.Result = C.Result>(perm: Permission, cmd: Cmd<I, R>) {
  return async (input: I): Promise<R> => {
    const actor = await requireActor(perm);
    const r = await cmd(actor, await requestMeta(), input);
    revalidatePath("/console", "layout");
    return r;
  };
}

export async function setProduct(i: Parameters<typeof C.setProduct>[2]) { return action("business.manage_all", C.setProduct)(i); }
export async function decideProductRequest(i: Parameters<typeof C.decideProductRequest>[2]) { return action("business.manage_all", C.decideProductRequest)(i); }
export async function setRunIntake(i: Parameters<typeof C.setRunIntake>[2]) { return action("business.manage_all", C.setRunIntake)(i); }
export async function setCustomDomain(i: Parameters<typeof C.setCustomDomain>[2]) { return action("business.manage_all", C.setCustomDomain)(i); }
export async function setCustomDomainLive(i: Parameters<typeof C.setCustomDomainLive>[2]) { return action("business.manage_all", C.setCustomDomainLive)(i); }
export async function setPoweredBy(i: Parameters<typeof C.setPoweredBy>[2]) { return action("business.manage_all", C.setPoweredBy)(i); }
export async function setSuspended(i: Parameters<typeof C.setSuspended>[2]) { return action("business.manage_all", C.setSuspended)(i); }
export async function startDeletion(i: Parameters<typeof C.startDeletion>[2]) { return action("business.manage_all", C.startDeletion)(i); }
export async function restoreBusiness(i: Parameters<typeof C.restoreBusiness>[2]) { return action("business.manage_all", C.restoreBusiness)(i); }
export async function changePlan(i: Parameters<typeof C.changePlan>[2]) { return action("business.manage_all", C.changePlan)(i); }
export async function setSeats(i: Parameters<typeof C.setSeats>[2]) { return action("business.manage_all", C.setSeats)(i); }
export async function adjustCredits(i: Parameters<typeof C.adjustCredits>[2]) { return action("business.manage_all", C.adjustCredits)(i); }
export async function reverseCredits(i: Parameters<typeof C.reverseCredits>[2]) { return action("business.manage_all", C.reverseCredits)(i); }
export async function createBusinessLogin(i: Parameters<typeof C.createBusinessLogin>[2]) { return action("business.manage_all", C.createBusinessLogin)(i); }
export async function createStaffLogin(i: Parameters<typeof C.createStaffLogin>[2]) { return action("platform.console", C.createStaffLogin)(i); }
export async function changeOwner(i: Parameters<typeof C.changeOwner>[2]) { return action("business.manage_all", C.changeOwner)(i); }
export async function createBusiness(i: Parameters<typeof C.createBusiness>[2]) { return action("business.manage_all", C.createBusiness)(i); }
export async function publishPrices(i: Parameters<typeof C.publishPrices>[2]) { return action("plans.manage", C.publishPrices)(i); }
export async function setProviderPaused(i: Parameters<typeof C.setProviderPaused>[2]) { return action("integrations.manage", C.setProviderPaused)(i); }
export async function rotateKey(i: Parameters<typeof C.rotateKey>[2]) { return action("integrations.manage", C.rotateKey)(i); }
export async function setKeyRevoked(i: Parameters<typeof C.setKeyRevoked>[2]) { return action("integrations.manage", C.setKeyRevoked)(i); }
export async function setResearchModel(i: Parameters<typeof C.setResearchModel>[2]) { return action("integrations.manage", C.setResearchModel)(i); }
/** The models the research AI provider offers, for the card's pickers. Read-only: nothing is saved. */
export async function researchModelOptions(i: Parameters<typeof C.researchModelOptions>[2]) { return action("integrations.manage", C.researchModelOptions)(i); }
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
export async function syncProviderNow(i: Parameters<typeof C.syncProviderNow>[2]) { return action("integrations.manage", C.syncProviderNow)(i); }
export async function setSpendCap(i: Parameters<typeof C.setSpendCap>[2]) { return action("integrations.manage", C.setSpendCap)(i); }
export async function setMailWebhookSecret(i: Parameters<typeof C.setMailWebhookSecret>[2]) { return action("integrations.manage", C.setMailWebhookSecret)(i); }
export async function resendDeliveries(i: Parameters<typeof C.resendDeliveries>[2]) { return action("integrations.manage", C.resendDeliveries)(i); }
export async function retryJobs(i: Parameters<typeof C.retryJobs>[2]) { return action("integrations.manage", C.retryJobs)(i); }
export async function setQueuePaused(i: Parameters<typeof C.setQueuePaused>[2]) { return action("integrations.manage", C.setQueuePaused)(i); }
export async function changeRouting(i: Parameters<typeof C.changeRouting>[2]) { return action("integrations.manage", C.changeRouting)(i); }
export async function setDefaultRouting(i: Parameters<typeof C.setDefaultRouting>[2]) { return action("integrations.manage", C.setDefaultRouting)(i); }
export async function applyDefaultRouting(i: Parameters<typeof C.applyDefaultRouting>[2]) { return action("integrations.manage", C.applyDefaultRouting)(i); }
export async function setRoutingRule(i: Parameters<typeof C.setRoutingRule>[2]) { return action("integrations.manage", C.setRoutingRule)(i); }
export async function requestAccess(i: Parameters<typeof C.requestAccess>[2]) { return action("business.manage_all", C.requestAccess)(i); }
export async function updateAccess(i: Parameters<typeof C.updateAccess>[2]) { return action("business.manage_all", C.updateAccess)(i); }
export async function setAlertStatus(i: Parameters<typeof C.setAlertStatus>[2]) { return action("platform.console", C.setAlertStatus)(i); }
export async function signOutPerson(i: Parameters<typeof C.signOutPerson>[2]) { return action("platform.console", C.signOutPerson)(i); }
export async function postIncidentUpdate(i: Parameters<typeof C.postIncidentUpdate>[2]) { return action("platform.console", C.postIncidentUpdate)(i); }
export async function setIncidentNotify(i: Parameters<typeof C.setIncidentNotify>[2]) { return action("platform.console", C.setIncidentNotify)(i); }
export async function advanceIncident(i: Parameters<typeof C.advanceIncident>[2]) { return action("platform.console", C.advanceIncident)(i); }
/** Stops automatic fixing for one problem (with a reason) or hands it back to the fixer. Audited. */
export async function setProblemStatus(i: Parameters<typeof Ops.setProblemStatus>[2]) { return action("platform.console", Ops.setProblemStatus)(i); }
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
export async function setCallingWebhookKey(i: { publicKey: string }) {
  return calling(async (a) => {
    const k = String(i?.publicKey ?? "").trim();
    // An Ed25519 public key, base64: 32 bytes.
    if (!/^[A-Za-z0-9+/]{43}=$/.test(k)) throw new I.TelephonyRefused("Paste the public key from the voice provider’s portal (44 characters ending in =)");
    await withPlatform({ userId: a.userId }, (q) => I.setWebhookSecret(q, a, "Telnyx", k));
    return "Webhook key saved. Only events signed with it are accepted.";
  });
}
export async function importDoNotCall(i: { areaCodes: string; numbers: string; source: string }) {
  return calling(async (a) => {
    const r = await withPlatform({ userId: a.userId }, (q) => I.calling.importDnc(q, a, { areaCodes: String(i?.areaCodes ?? "").split(/[\s,;]+/), numbers: String(i?.numbers ?? ""), source: String(i?.source ?? "") }));
    return `Do Not Call list updated: ${r.added.toLocaleString("en-US")} numbers in, ${r.removed.toLocaleString("en-US")} old entries replaced.`;
  });
}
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
