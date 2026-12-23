/**
 * Server action for the last business sign-up step (`/sign-up/business`). No session yet: the verified sign-up
 * cookie is the proof, and the identity module checks every answer again before it creates the business.
 */
"use server";
import { cookies } from "next/headers";
import { completeSignup } from "@/platform/business/signup";
import { requestMeta } from "@/shared/security/request-context";
import { setPending } from "../../flow";
import { REFERRAL_COOKIE, RESELLER_COOKIE, SIGNUP_COOKIE } from "../cookie";

/** The step a field error belongs to, so the form goes back to it. */
type Step = "here" | "biz" | "agents" | "size" | "invite";
/** The answer to finishing business sign-up. */
export type OnboardResult =
  | { ok: true; name: string; invited: boolean }
  | { ok: false; step: Step; eh?: string; en?: string; ei?: string; eri?: string; err?: string; es?: string; ee?: string; gone?: boolean };

const PRODUCT = new Set(["prove", "launch", "run"]);

/** The last onboarding step: the server checks every answer (products, Run industry and result) again and creates the business. */
export async function finishOnboarding(input: { business: string; industry: string; teamSize: string; inviteEmail: string | null;
  hereFor?: string[]; run?: { industry: string; result: string } | null }): Promise<OnboardResult> {
  const jar = await cookies();
  const token = jar.get(SIGNUP_COOKIE)?.value;
  if (!token) return { ok: false, step: "here", gone: true };
  const r = await completeSignup(token, {
    business: String(input.business ?? ""), industry: String(input.industry ?? ""), teamSize: String(input.teamSize ?? ""),
    inviteEmail: input.inviteEmail === null ? null : String(input.inviteEmail),
    hereFor: Array.isArray(input.hereFor) ? input.hereFor.filter((x): x is "prove" | "launch" | "run" => PRODUCT.has(String(x))).slice(0, 3) : [],
    run: input.run ? { industry: String(input.run.industry ?? "").slice(0, 60), result: String(input.run.result ?? "").slice(0, 80) } : null,
    referral: jar.get(REFERRAL_COOKIE)?.value ?? null,
    reseller: jar.get(RESELLER_COOKIE)?.value ?? null,
  }, await requestMeta());
  switch (r.status) {
    case "ok":
      jar.delete(SIGNUP_COOKIE);
      jar.delete(REFERRAL_COOKIE);
      jar.delete(RESELLER_COOKIE);
      await setPending(r.pendingToken);
      return { ok: true, name: r.business, invited: r.invited };
    case "invalid": {
      const e = r.errors;
      const step: Step = e.hereFor ? "here" : e.business || e.industry ? "biz" : e.runIndustry || e.runResult ? "agents" : e.teamSize ? "size" : "invite";
      return { ok: false, step, eh: e.hereFor, en: e.business, ei: e.industry, eri: e.runIndustry, err: e.runResult, es: e.teamSize, ee: e.inviteEmail };
    }
    default:
      jar.delete(SIGNUP_COOKIE);
      return { ok: false, step: "here", gone: true };
  }
}
