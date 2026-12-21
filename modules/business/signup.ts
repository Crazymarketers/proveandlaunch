/**
 * Onboarding after a verified sign-up: checks the onboarding form, then creates the business, its owner, its settings
 * and its billing account in one transaction, and optionally invites a first teammate.
 */

import "server-only";
import { randomUUID } from "node:crypto";
import { withAnonymous, actAs } from "@/shared/db/tenant";
import { audit } from "@/shared/security/audit";
import { publish } from "@/shared/events/outbox";
import { createBusinessFromSignup, okEmail, signupState, SIGNUP } from "@/modules/identity/signup";
import { mailInvitation } from "@/modules/identity/invitations";
import { createSession } from "@/modules/identity/sessions";
import * as Dir from "@/modules/identity/directory";
import * as Ledger from "@/modules/billing/ledger";
import * as Billing from "@/modules/billing/accounts";
import { recordReferral } from "@/modules/billing/wallet";
import { joinReseller, resellerCodeOk } from "@/modules/billing/resellers";
import { priceBook } from "@/modules/admin/price-book";
import { createSettings } from "./settings";
import { INDUSTRIES, TEAM_SIZES } from "./options";
import { DEFAULT_PRODUCTS, hasAnyProduct, productList, type Product, type Products } from "@/modules/identity/entitlements";
import { checkRunIntake } from "@/modules/identity/run-intake";

/**
 * What the onboarding form sends. `hereFor` is the answer to "What are you here for?" (Research, Sales, Agents; one or
 * more), and with Agents, `run` is the industry and the result the agents work towards.
 */
export type OnboardInput = { business: string; industry: string; teamSize: string; inviteEmail: string | null; hereFor?: Product[]; run?: { industry: string; result: string } | null;
  /** A referral code from a `/sign-up?ref=` link; a bad or unknown code is ignored, never an error. */
  referral?: string | null;
  /** A reseller's code from a `/sign-up?reseller=` link (BetaSMS spec phase 3): the business buys SMS credits from that reseller. */
  reseller?: string | null };
type Errors = Partial<Record<keyof OnboardInput | "runIndustry" | "runResult", string>>;
/** The created business and a pending session (MFA still to set up), or field errors. */
export type CompleteResult =
  | { status: "ok"; tenantId: string; userId: string; business: string; invited: boolean; pendingToken: string; pendingExpires: Date }
  | { status: "invalid"; errors: Errors }
  | { status: "gone" | "email_taken" };

/**
 * The products switched on from "What are you here for?". Older forms that don't send it get Sales (the product sign-up
 * offered before). Null when the answer has nothing valid in it.
 */
export function hereFor(i: Pick<OnboardInput, "hereFor">): Products | null {
  if (i.hereFor === undefined) return { ...DEFAULT_PRODUCTS };
  if (!Array.isArray(i.hereFor)) return null;
  // SMS isn't offered at sign-up: it's added to Launch or Run later, from Billing.
  const p: Products = { prove: i.hereFor.includes("prove"), launch: i.hereFor.includes("launch"), run: i.hereFor.includes("run"), sms: false };
  return hasAnyProduct(p) ? p : null;
}

const slugify = (s: string) => (s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "business") + "-" + randomUUID().slice(0, 6);

/** Field errors for the onboarding form; empty when it's fine. */
export function checkOnboarding(i: OnboardInput): Errors {
  const e: Errors = {};
  if (!String(i.business ?? "").trim()) e.business = "Enter your business name.";
  else if (i.business.trim().length > 200) e.business = "Use 200 characters or fewer.";
  if (!(INDUSTRIES as readonly string[]).includes(i.industry)) e.industry = "Choose an industry. Pick Other if none fits.";
  if (!(TEAM_SIZES as readonly string[]).includes(i.teamSize)) e.teamSize = "Choose a team size.";
  if (i.inviteEmail !== null && !okEmail(String(i.inviteEmail))) e.inviteEmail = "Enter an email like name@business.com, or skip for now.";
  const chosen = hereFor(i);
  if (!chosen) e.hereFor = "Choose at least one: Research, Sales or Agents.";
  else if (chosen.run) {
    const r = checkRunIntake(i.run);
    if (r.industry) e.runIndustry = r.industry;
    else if (r.result) e.runResult = r.result;
  }
  // The first invite is a salesperson, so it only makes sense with Sales.
  if (chosen && !chosen.launch && i.inviteEmail !== null) e.inviteEmail = "Invites to salespeople come with Sales. Skip this for now.";
  return e;
}

/**
 * The last onboarding step: creates the business on a Starter trial with its included credits, the owner,
 * and the first invitation, all in one transaction with their audit entries. The owner then sets up
 * two-step sign-in before the dashboard opens (owners always need it).
 */
export async function completeSignup(token: string, input: OnboardInput, meta: { ip: string; userAgent: string }): Promise<CompleteResult> {
  const errors = checkOnboarding(input);
  if (Object.keys(errors).length) return { status: "invalid", errors };
  const business = input.business.trim();
  const invite = input.inviteEmail?.trim().toLowerCase() || null;
  const st = await signupState(token);
  if (!st || !st.verified) return { status: "gone" };
  if (invite && invite === st.email.toLowerCase()) return { status: "invalid", errors: { inviteEmail: "That’s your own email. Invite someone from your team, or skip for now." } };

  const out = await withAnonymous(async (q) => {
    const products = hereFor(input)!;
    // A reseller sells SMS, so its customers start with the SMS add-on on (only where it can be: with Sales or Agents).
    const viaReseller = !!input.reseller && (products.launch || products.run) && await resellerCodeOk(q, input.reseller);
    if (viaReseller) products.sms = true;
    const c = await createBusinessFromSignup(q, token, { business, slug: slugify(business), industry: input.industry, teamSize: input.teamSize, inviteEmail: invite,
      products, runIntake: products.run && input.run ? { industry: input.run.industry, result: input.run.result } : null });
    if (c.status !== "ok") return c;
    await actAs(q, { tenantId: c.tenantId, userId: c.userId, role: "owner" });
    const starter = (await priceBook(q)).plans.find((p) => p.key === "starter");
    if (!starter) throw new Error("The Starter plan isn't in the price book");
    await Dir.updateTenant(q, c.tenantId, { planKey: starter.key, planId: starter.id, seats: starter.seats });
    if (starter.credits > 0) await Ledger.addEntry(q, { tenantId: c.tenantId, delta: starter.credits, reason: `${starter.name} plan credits`, kind: "opening", actorUserId: c.userId });
    await Billing.openAccount(q, c.tenantId, new Date(Date.now() + SIGNUP.trialDays * 86_400_000));
    await createSettings(q, c.tenantId);
    await recordReferral(q, c.tenantId, input.referral);
    // SMS was switched on only because of the reseller: if joining failed after all (it filled up or was switched off
    // a moment ago), the whole sign-up rolls back rather than leave a business with SMS and no reseller (S-261).
    if (!(await joinReseller(q, c.tenantId, input.reseller, business)) && viaReseller) throw new Error("The reseller's link stopped working during sign-up");
    await audit(q, { action: "business.signed_up", targetType: "business", targetId: c.tenantId, ip: meta.ip, userAgent: meta.userAgent,
      metadata: { field: "Plan", before: "—", after: `${starter.name} trial · ${productList(products)}`, label: `Business created` } });
    await publish(q, { type: "business.signed_up", tenantId: c.tenantId, payload: { businessId: c.tenantId, name: business, plan: starter.key } });
    if (invite) {
      await audit(q, { action: "team.invited", targetType: "invitation", targetId: c.invitationId!, ip: meta.ip, userAgent: meta.userAgent,
        metadata: { field: "Role", before: "—", after: "Sales", label: `Invited ${invite}` } });
      await publish(q, { type: "user.invited", tenantId: c.tenantId, payload: { email: invite, role: "sales" } });
    }
    return { ...c, ownerName: (await Dir.userNames(q, [c.userId])).get(c.userId) ?? "Your manager" };
  });
  if (out.status === "name_taken") return { status: "invalid", errors: { business: "A business with this name already uses Prove and Launch. Add your city or trading name." } };
  if (out.status !== "ok") return { status: out.status };

  // Sent after the commit, so nobody gets a link to a business that was rolled back.
  if (out.inviteToken && invite) await mailInvitation({ to: invite, business, inviter: out.ownerName, token: out.inviteToken });
  const pending = await createSession(out.userId, { ip: meta.ip, userAgent: meta.userAgent, mfaPassed: false, pending: true });
  return { status: "ok", tenantId: out.tenantId, userId: out.userId, business, invited: !!invite, pendingToken: pending.token, pendingExpires: pending.expiresAt };
}
