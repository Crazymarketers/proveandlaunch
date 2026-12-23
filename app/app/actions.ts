/**
 * Server actions for the owner screens. Each one checks the permission on the server for the actor's own
 * business before the command runs; the command checks again and audits in the same transaction.
 */
"use server";
import { revalidatePath } from "next/cache";
import * as C from "@/platform/business/commands";
import { can, type Actor, type Permission } from "@/platform/identity/permissions";
import { requireActor, requestMeta } from "@/shared/security/request-context";
import * as I from "@/platform/integrations";
import * as P from "@/platform/payments";
import { asOwner } from "./owner";
import { ZodError } from "zod";
import { asActor } from "@/shared/security/guard";
import * as Support from "@/platform/admin/support";

type Cmd<I> = (actor: Actor, meta: C.Meta, input: I) => Promise<C.Result>;
async function action<I>(perm: Permission, cmd: Cmd<I>, input: I): Promise<C.Result> {
  const actor = await requireActor("business.read_own", { signIn: "/sign-in" });
  if (!can(actor, perm, { tenantId: actor.tenantId })) return { ok: false, error: "Only the owner can do this." };
  const r = await cmd(actor, await requestMeta(), input);
  revalidatePath("/app", "layout");
  return r;
}

/** Invites someone to the business by email (owner only). */
export async function inviteMember(i: Parameters<typeof C.inviteMember>[2]) { return action("team.manage", C.inviteMember, i); }
/** Creates a login directly with a temporary password, for staff without a reachable email. */
export async function createMemberLogin(i: Parameters<typeof C.createMemberLogin>[2]) { return action("team.manage", C.createMemberLogin, i); }
/** Sends an invitation again. */
export async function resendInvite(i: Parameters<typeof C.resendInvite>[2]) { return action("team.manage", C.resendInvite, i); }
/** Withdraws an invitation that hasn't been accepted. */
export async function withdrawInvite(i: Parameters<typeof C.withdrawInvite>[2]) { return action("team.manage", C.withdrawInvite, i); }
/** Removes someone from the business, or withdraws their invitation; their leads can be moved to someone else. */
export async function removeMember(i: Parameters<typeof C.removeMember>[2]) { return action("team.manage", C.removeMember, i); }
/** Brings back someone who was removed. */
export async function restoreMember(i: Parameters<typeof C.restoreMember>[2]) { return action("team.manage", C.restoreMember, i); }
/** Resets someone's sign-in (password and two-step) when they are locked out. */
export async function resetAccess(i: Parameters<typeof C.resetAccess>[2]) { return action("team.manage", C.resetAccess, i); }
/** Changes someone's role. Only the owner assigns business roles, and nobody changes their own. */
export async function changeRole(i: Parameters<typeof C.changeRole>[2]) { return action("team.manage", C.changeRole, i); }
/** Chooses which services someone may use. Only the owner, never for themselves or another owner. */
export async function setServices(i: Parameters<typeof C.setServices>[2]) { return action("team.manage", C.setServices, i); }
/** Downloads the Activity list (everyone or one person) as CSV. Owner-only and audited. */
export async function exportActivity(i: Parameters<typeof C.exportActivity>[2]) { return action("business.settings", C.exportActivity, i); }
/** Saves the business's settings. */
export async function saveSettings(i: Parameters<typeof C.saveSettings>[2]) { return action("business.settings", C.saveSettings, i); }
/** Requires two-step sign-in for everyone in the business, or not. */
export async function setRequireMfa(i: Parameters<typeof C.setRequireMfa>[2]) { return action("business.settings", C.setRequireMfa, i); }
/** Exports the business's data as CSV. The business name is typed to confirm, and the export is audited. */
export async function exportData(i: Parameters<typeof C.exportData>[2]) { return action("business.settings", C.exportData, i); }
/** Asks the platform to close the business's account (name typed to confirm; staff confirm by email). */
export async function requestClosing(i: Parameters<typeof C.requestClosing>[2]) { return action("business.settings", C.requestClosing, i); }
/** Saves the branded app's look (name, colours) for a business with its own app. */
export async function saveAppLook(i: Parameters<typeof C.saveAppLook>[2]) { return action("business.settings", C.saveAppLook, i); }
/** Removes the branded app's logo. */
export async function removeAppLogo() { return action("business.settings", (a, m) => C.removeAppLogo(a, m), undefined); }
/** The branded app's logo, as a file upload (FormData "logo"). The bytes are checked by the command, never the file name or type. */
export async function uploadAppLogo(form: FormData) {
  // Who is asking comes before reading the file.
  const me = await requireActor("business.read_own", { signIn: "/sign-in" });
  if (!can(me, "business.settings", { tenantId: me.tenantId })) return { ok: false, error: "Only the owner can do this." } as C.Result;
  const f = form instanceof FormData ? form.get("logo") : null;
  const file = f instanceof Blob && f.size <= 2_000_000 ? { bytes: new Uint8Array(await f.arrayBuffer()), size: f.size } : { bytes: new Uint8Array(), size: f instanceof Blob ? f.size : 0 };
  return action("business.settings", C.uploadAppLogo, file);
}
/** Asks the platform for another product (Prove, Launch or Run); staff approve it in the console. */
export async function requestProduct(i: Parameters<typeof C.requestProduct>[2]) { return action("billing.manage", C.requestProduct, i); }
/** Sets or removes the business's monthly AI cap (owner only). */
export async function setAiMonthlyCap(i: Parameters<typeof C.setAiMonthlyCap>[2]) { return action("billing.manage", C.setAiMonthlyCap, i); }
/** Changes the business's plan. */
export async function changePlan(i: Parameters<typeof C.changePlan>[2]) { return action("billing.manage", C.changePlan, i); }
/** Starts a Stripe checkout for a plan or credit pack. */
export async function startCheckout(i: Parameters<typeof C.startCheckout>[2]) { return action("billing.manage", C.startCheckout, i); }
/**
 * Confirms a finished checkout when the person comes back from Stripe. The session is read from Stripe itself (never
 * trusted from the browser) and fulfilled once, whether this or the webhook gets there first.
 */
export async function confirmCheckout(i: Parameters<typeof C.confirmCheckout>[2]) { return action("billing.manage", C.confirmCheckout, i); }
/** Settings → Security: the owner approves or refuses ProveAndLaunch support looking inside the business. */
export async function decideSupportAccess(i: { id: string; approve: boolean }) { return action("business.settings", Support.decide, i); }
/** Opens the Stripe customer portal for invoices and payment methods. */
export async function openPortal() { return action("billing.manage", (a, m) => C.openPortal(a, m), undefined); }

// The business's own RingCentral (only shown to owners when RingCentral calling is available). Checked and audited in the module.
async function phoneSetting(fn: (q: import("@/shared/db/client").Queryable, a: Actor) => Promise<void>, message: string): Promise<C.Result> {
  const actor = await requireActor("business.read_own", { signIn: "/sign-in" });
  if (!can(actor, "business.settings", { tenantId: actor.tenantId })) return { ok: false, error: "Only the owner can do this." };
  try { await asActor(actor, (q) => fn(q, actor)); }
  catch (e) { return { ok: false, error: e instanceof Error && /isn’t available/.test(e.message) ? e.message + "." : "That wasn’t saved. Try again." }; }
  revalidatePath("/app/settings");
  return { ok: true, message };
}
/** Lets the team connect their own RingCentral lines, or turns that off. */
export async function setUsesRingCentral(i: { on: boolean }) {
  return phoneSetting((q, a) => I.phoneLine.setBusinessUses(q, a, !!i?.on), i?.on ? "Your team can now connect their own RingCentral in Your settings." : "RingCentral calling is off. Your team can’t call from Prove and Launch.");
}
/**
 * Records that the business plays a recording announcement on RingCentral calls. Recordings and transcripts are only
 * brought in once this is confirmed, because recording without notice is unlawful in many places.
 */
export async function setRecordingAnnouncement(i: { on: boolean }) {
  return phoneSetting((q, a) => I.phoneLine.setAnnouncementConfirmed(q, a, !!i?.on), i?.on ? "Thanks. Recordings and transcripts from RingCentral will now show on your leads." : "We’ll stop bringing in RingCentral recordings and transcripts.");
}

/**
 * Company settings → Connections: the business's own email sequence account. The key goes straight to the server,
 * is checked with the service, stored encrypted for this business only, and is never sent back to the browser.
 */
export async function connectSequencer(i: { providerKey: string; apiKey: string }): Promise<C.Result> {
  const actor = await requireActor("business.read_own", { signIn: "/sign-in" });
  if (!can(actor, "integrations.connect", { tenantId: actor.tenantId })) return { ok: false, error: "Only the owner can do this." };
  if (typeof i?.providerKey !== "string" || typeof i?.apiKey !== "string") return { ok: false, error: "Paste the API key first.", field: "apiKey" };
  const r = await I.outreach.connectSequencer(actor, { providerKey: i.providerKey, apiKey: i.apiKey });
  revalidatePath("/app", "layout");
  return r.ok ? { ok: true, message: r.message } : r;
}
/** Disconnects the business's email sequence account and deletes its key here. */
export async function disconnectSequencer(i: { providerKey: string }): Promise<C.Result> {
  const actor = await requireActor("business.read_own", { signIn: "/sign-in" });
  if (!can(actor, "integrations.connect", { tenantId: actor.tenantId })) return { ok: false, error: "Only the owner can do this." };
  try { await asOwner(actor, (q) => I.outreach.disconnectSequencer(q, actor, String(i?.providerKey ?? ""))); }
  catch (e) { return { ok: false, error: e instanceof Error && /isn’t an email sequence/.test(e.message) ? e.message : "That didn’t go through. Nothing was changed. Try again." }; }
  revalidatePath("/app", "layout");
  return { ok: true, message: "Disconnected. The key was deleted here. Delete the webhook in your sequence account too." };
}

// Company settings → Phone: the business's numbers (billed in credits), call recording, and the carrier texting
// registration. The voice account belongs to ProveAndLaunch; nothing here names the service that carries the calls.
async function phone<T>(fn: (actor: Actor) => Promise<T>, done: (v: T) => C.Result): Promise<C.Result> {
  const actor = await requireActor("business.read_own", { signIn: "/sign-in" });
  if (!can(actor, "business.settings", { tenantId: actor.tenantId })) return { ok: false, error: "Only the owner can do this." };
  let r: C.Result;
  try { r = done(await fn(actor)); }
  catch (e) {
    if (e instanceof I.TelephonyRefused) return { ok: false, error: /[.!?]$/.test(e.message) ? e.message : `${e.message}.` };
    if (e instanceof ZodError) { const i = e.issues[0]; return { ok: false, error: i.message === "Required" ? "Fill this in." : i.message, field: String(i.path[0] ?? "") }; }
    if (e instanceof I.ProviderUnavailable || e instanceof I.ProviderError) return { ok: false, error: "The phone service didn’t answer. Nothing was bought or charged. Try again in a minute." };
    console.error(`[phone] ${e instanceof Error ? e.message.slice(0, 200) : "unknown error"}`);
    return { ok: false, error: "That didn’t go through. Nothing was changed. Try again." };
  }
  revalidatePath("/app", "layout");
  return r;
}
/** Finds phone numbers free in an area code. */
export async function searchPhoneNumbers(i: { areaCode: string }) {
  return phone((a) => asOwner(a, (q) => I.calling.searchNumbers(q, a, { areaCode: String(i?.areaCode ?? "").trim() })),
    (choices) => ({ ok: true, message: choices.length ? `${choices.length} number${choices.length === 1 ? "" : "s"} found` : "No numbers free in that area code. Try a nearby one.", data: { choices } }));
}
/** Buys a phone number for the business, paid in credits. */
export async function buyPhoneNumber(i: { e164: string; credits: number }) {
  return phone((a) => asOwner(a, (q) => I.calling.buyNumber(q, a, { e164: String(i?.e164 ?? ""), credits: Number(i?.credits) })),
    (n) => ({ ok: true, message: n.status === "active" ? "Number added. Your team can call from it now." : "Number ordered. It’s ready in a few minutes." }));
}
/** Releases a phone number (typed confirmation), so it stops costing credits. */
export async function releasePhoneNumber(i: { numberId: string; typed: string }) {
  return phone((a) => asOwner(a, (q) => I.calling.releaseNumber(q, a, { numberId: String(i?.numberId ?? ""), typed: String(i?.typed ?? "") })),
    () => ({ ok: true, message: "Number released. It no longer costs credits." }));
}
/** Turns call recording on (with the disclosure played first) or off. */
export async function setCallRecording(i: { on: boolean }) {
  return phone((a) => asOwner(a, (q) => I.calling.setRecordCalls(q, a, i?.on === true)),
    () => ({ ok: true, message: i?.on === true ? "Calls will be recorded, with the disclosure played first." : "Calls won’t be recorded." }));
}
/** Saves the business's texting (10DLC) registration details for the platform to submit to the carriers. */
export async function saveTextingRegistration(i: Record<string, unknown>) {
  return phone((a) => asOwner(a, (q) => I.calling.saveRegistration(q, a, i)),
    () => ({ ok: true, message: "Saved. We’ll submit it to the carriers and tell you when texting is approved." }));
}

// Company settings → Payments: the business's own Stripe account and the products the team invoices for.
async function payments<T>(fn: (actor: Actor, meta: C.Meta) => Promise<T>, done: (v: T) => C.Result): Promise<C.Result> {
  const actor = await requireActor("business.read_own", { signIn: "/sign-in" });
  if (!can(actor, "payments.manage", { tenantId: actor.tenantId })) return { ok: false, error: "Only the owner can do this." };
  let r: C.Result;
  try { r = done(await fn(actor, await requestMeta())); }
  catch (e) {
    if (e instanceof P.PaymentsError) return e.field ? { ok: false, error: e.message, field: e.field } : { ok: false, error: e.message };
    if (e instanceof P.PaymentsDown) return { ok: false, error: e.message };
    console.error(JSON.stringify({ level: "error", msg: "payments action failed", error: (e as Error).message?.slice(0, 200) }));
    return { ok: false, error: "That didn’t go through. Nothing was changed. Try again." };
  }
  revalidatePath("/app", "layout");
  return r;
}
/** Returns Stripe's one-time setup link; the page sends the owner there. */
export async function connectStripe() {
  return payments((a, m) => asOwner(a, (q) => P.startConnect(q, a, m)), (v) => ({ ok: true, message: "Opening Stripe…", data: { url: v.url } }));
}
/** Re-reads the business's Stripe account status (ready, needs details, not connected). */
export async function checkStripe() {
  return payments((a, m) => asOwner(a, (q) => P.refreshAccount(q, a, m)),
    (s) => ({ ok: true, message: !s ? "Not connected yet" : s.status === "ready" ? "Connected. You’re ready to take payments." : s.status === "restricted" ? "Stripe still needs a few details." : "Still setting up in Stripe." }));
}
/** Disconnects the business's Stripe account. Their Stripe account and its money are untouched. */
export async function disconnectStripe() {
  return payments((a, m) => asOwner(a, (q) => P.disconnect(q, a, m)), () => ({ ok: true, message: "Disconnected. Your Stripe account and its money are untouched." }));
}
/** Adds or edits a product the team can invoice for. */
export async function saveProduct(i: { id?: string; name: string; description?: string; amount: number; currency: string }) {
  return payments((a, m) => asOwner(a, (q) => P.saveProduct(q, a, m, i as Parameters<typeof P.saveProduct>[3])), (p) => ({ ok: true, message: i.id ? `${p.name} saved` : `${p.name} added` }));
}
/** Archives a product or brings it back. */
export async function setProductActive(i: { id: string; active: boolean }) {
  return payments((a, m) => asOwner(a, (q) => P.setProductActive(q, a, m, String(i?.id ?? ""), !!i?.active)), () => ({ ok: true, message: i.active ? "Product brought back" : "Product archived" }));
}
