/**
 * The policy check that runs before every tool call an agent makes (blueprint layer 4, "policy-as-code").
 *
 * Pure: the orchestrator gathers the facts (opt-out list, consent records, the destination's BAA status) and this
 * decides. Five checks, each reported with its reason so the evidence log and the "why" view show the whole result:
 *
 * 1. consent: nobody on the opt-out list is contacted on any channel; an outbound call or text needs express consent
 *    (TCPA), unless it replies inside a conversation the person started.
 * 2. quiet hours: calls and texts only 8am–9pm in the recipient's time zone (shared/compliance/calling-hours.ts). This
 *    defers rather than blocks, with the next allowed time, so a reminder isn't lost.
 * 3. jurisdiction: only people in countries the business allows (US only at launch). Unknown counts as not allowed.
 * 4. data class: health and legal data go only to a provider with a signed BAA or a model we host in the US; personal
 *    data goes to an outside model only once masked (./masking.ts).
 * 5. money: amounts and discounts within the business's limits.
 *
 * Any block wins over a deferral. A block is never silent: the orchestrator hands the task to a person with the reason.
 */

import { callingWindow, windowLabel } from "@/shared/compliance/calling-hours";
import { CONSENT_CHANNELS, PROTECTED_CLASSES, QUIET_HOUR_CHANNELS, type Destination, type Limits, type Sensitivity } from "./types";
import type { SkillAction } from "./skills";

/** The facts one check needs. */
export type PolicyRequest = {
  action: Pick<SkillAction, "class" | "channel" | "sends">;
  at: Date;
  limits: Limits;
  /** Who it reaches, if anyone: their number or email, and their country (ISO alpha-2). */
  recipient?: { e164?: string | null; email?: string | null; country?: string | null } | null;
  /** True when replying inside a conversation the person started (they texted or called first). */
  inbound?: boolean;
  consent: { optedOut: boolean; express: boolean };
  dataClasses: readonly Sensitivity[];
  destination: Destination;
  /** True only when the payload was masked by a complete masker (Presidio), see ./masking.ts. */
  masked: boolean;
  amountCents?: number | null;
  discountPct?: number | null;
};

/** One check's verdict. */
export type PolicyCheck = { name: "consent" | "quiet_hours" | "jurisdiction" | "data_class" | "money"; ok: boolean; reason: string | null };
/** The whole result: allow, block (a person must look) or defer (try again at retryAt). */
export type PolicyResult = { outcome: "allow" | "block" | "defer"; retryAt: Date | null; checks: PolicyCheck[] };

const pass = (name: PolicyCheck["name"]): PolicyCheck => ({ name, ok: true, reason: null });
const fail = (name: PolicyCheck["name"], reason: string): PolicyCheck => ({ name, ok: false, reason });

function consent(r: PolicyRequest): PolicyCheck {
  if (!r.recipient || !r.action.sends) return pass("consent");
  if (r.consent.optedOut) return fail("consent", "This person asked not to be contacted");
  if (r.action.channel && CONSENT_CHANNELS.includes(r.action.channel) && !r.inbound && !r.consent.express) {
    return fail("consent", "No express consent on record for calls or texts to this person");
  }
  return pass("consent");
}

function quietHours(r: PolicyRequest): { check: PolicyCheck; retryAt: Date | null } {
  const e164 = r.recipient?.e164;
  if (!r.action.sends || !r.action.channel || !QUIET_HOUR_CHANNELS.includes(r.action.channel) || !e164) return { check: pass("quiet_hours"), retryAt: null };
  const w = callingWindow(e164, r.at);
  if (w.allowed) return { check: pass("quiet_hours"), retryAt: null };
  return { check: fail("quiet_hours", `Outside ${windowLabel(w)} in the recipient's time zone`), retryAt: w.nextAllowedAt ?? new Date(r.at.getTime() + 12 * 3600_000) };
}

function jurisdiction(r: PolicyRequest): PolicyCheck {
  if (!r.recipient || !r.action.sends) return pass("jurisdiction");
  const c = r.recipient.country?.toUpperCase() ?? null;
  if (!c) return fail("jurisdiction", "The person's country isn't known, so they aren't contacted");
  if (!r.limits.countries.includes(c)) return fail("jurisdiction", `The business doesn't contact people in ${c}`);
  return pass("jurisdiction");
}

function dataClass(r: PolicyRequest): PolicyCheck {
  const d = r.destination;
  if (d.kind === "internal") return pass("data_class");
  const protectedData = r.dataClasses.filter((c) => PROTECTED_CLASSES.includes(c));
  if (protectedData.length && !(d.baa || d.hosting === "self_hosted_us")) {
    return fail("data_class", `${protectedData.join(" and ")} data only goes to a provider with a signed BAA or a model we host in the US`);
  }
  if (d.kind === "model" && d.hosting === "outside" && r.dataClasses.some((c) => c !== "public" && c !== "internal") && !r.masked) {
    return fail("data_class", "Personal details must be masked before they go to an outside model");
  }
  return pass("data_class");
}

function money(r: PolicyRequest): PolicyCheck {
  if (r.amountCents != null && r.amountCents > r.limits.maxMoneyCents) return fail("money", "The amount is above the business's money limit");
  if (r.discountPct != null && r.discountPct > 0 && r.discountPct > r.limits.maxDiscountPct) return fail("money", "The discount is above the business's limit");
  return pass("money");
}

/** Runs every check. */
export function checkPolicy(r: PolicyRequest): PolicyResult {
  const q = quietHours(r);
  const checks = [consent(r), q.check, jurisdiction(r), dataClass(r), money(r)];
  const blocked = checks.some((c) => !c.ok && c.name !== "quiet_hours");
  if (blocked) return { outcome: "block", retryAt: null, checks };
  if (!q.check.ok) return { outcome: "defer", retryAt: q.retryAt, checks };
  return { outcome: "allow", retryAt: null, checks };
}
