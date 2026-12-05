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
import { priceBook } from "@/modules/admin/console";
import { createSettings } from "./settings";
import { INDUSTRIES, TEAM_SIZES } from "./options";

/** What the onboarding form sends. */
export type OnboardInput = { business: string; industry: string; teamSize: string; inviteEmail: string | null };
type Errors = Partial<Record<keyof OnboardInput, string>>;
/** The created business and a pending session (MFA still to set up), or field errors. */
export type CompleteResult =
  | { status: "ok"; tenantId: string; userId: string; business: string; invited: boolean; pendingToken: string; pendingExpires: Date }
  | { status: "invalid"; errors: Errors }
  | { status: "gone" | "email_taken" };

const slugify = (s: string) => (s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "business") + "-" + randomUUID().slice(0, 6);

/** Field errors for the onboarding form; empty when it's fine. */
export function checkOnboarding(i: OnboardInput): Errors {
  const e: Errors = {};
  if (!String(i.business ?? "").trim()) e.business = "Enter your business name.";
  else if (i.business.trim().length > 200) e.business = "Use 200 characters or fewer.";
  if (!(INDUSTRIES as readonly string[]).includes(i.industry)) e.industry = "Choose an industry. Pick Other if none fits.";
  if (!(TEAM_SIZES as readonly string[]).includes(i.teamSize)) e.teamSize = "Choose a team size.";
  if (i.inviteEmail !== null && !okEmail(String(i.inviteEmail))) e.inviteEmail = "Enter an email like name@business.com, or skip for now.";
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
    const c = await createBusinessFromSignup(q, token, { business, slug: slugify(business), industry: input.industry, teamSize: input.teamSize, inviteEmail: invite });
    if (c.status !== "ok") return c;
    await actAs(q, { tenantId: c.tenantId, userId: c.userId, role: "owner" });
    const starter = (await priceBook(q)).plans.find((p) => p.key === "starter");
    if (!starter) throw new Error("The Starter plan isn't in the price book");
    await Dir.updateTenant(q, c.tenantId, { planKey: starter.key, planId: starter.id, seats: starter.seats });
    if (starter.credits > 0) await Ledger.addEntry(q, { tenantId: c.tenantId, delta: starter.credits, reason: `${starter.name} plan credits`, kind: "opening", actorUserId: c.userId });
    await Billing.openAccount(q, c.tenantId, new Date(Date.now() + SIGNUP.trialDays * 86_400_000));
    await createSettings(q, c.tenantId);
    await audit(q, { action: "business.signed_up", targetType: "business", targetId: c.tenantId, ip: meta.ip, userAgent: meta.userAgent,
      metadata: { field: "Plan", before: "—", after: `${starter.name} trial`, label: `Business created` } });
    await publish(q, { type: "business.signed_up", tenantId: c.tenantId, payload: { businessId: c.tenantId, name: business, plan: starter.key } });
    if (invite) {
      await audit(q, { action: "team.invited", targetType: "invitation", targetId: c.invitationId!, ip: meta.ip, userAgent: meta.userAgent,
        metadata: { field: "Role", before: "—", after: "Sales", label: `Invited ${invite}` } });
      await publish(q, { type: "user.invited", tenantId: c.tenantId, payload: { email: invite, role: "sales" } });
    }
    return { ...c, ownerName: (await Dir.userNames(q, [c.userId])).get(c.userId) ?? "Your manager" };
  });
  if (out.status === "name_taken") return { status: "invalid", errors: { business: "A business with this name already uses ProveAndLaunch. Add your city or trading name." } };
  if (out.status !== "ok") return { status: out.status };

  // Sent after the commit, so nobody gets a link to a business that was rolled back.
  if (out.inviteToken && invite) await mailInvitation({ to: invite, business, inviter: out.ownerName, token: out.inviteToken });
  const pending = await createSession(out.userId, { ip: meta.ip, userAgent: meta.userAgent, mfaPassed: false, pending: true });
  return { status: "ok", tenantId: out.tenantId, userId: out.userId, business, invited: !!invite, pendingToken: pending.token, pendingExpires: pending.expiresAt };
}
