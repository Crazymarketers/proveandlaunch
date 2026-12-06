"use server";
import { after } from "next/server";
import { codeStep, newPasswordStep, passwordStep, recoveryStep, type Step } from "../flow";
import { requestPasswordReset } from "@/modules/identity/password-reset";
import { okEmail } from "@/modules/identity/signup";
import { parseLogin } from "@/modules/identity/staff-logins";

export type { Step } from "../flow";

export async function submitPassword(email: string, password: string): Promise<Step> {
  // A work email, or the username someone made for you.
  return passwordStep("business", email, password, (em) => (okEmail(em) || parseLogin(em)?.kind === "username" ? undefined : "Enter your work email or username."));
}
export async function submitCode(code: string, enrolling: boolean): Promise<Step> { return codeStep(code, enrolling); }
export async function submitRecovery(code: string): Promise<Step> { return recoveryStep(code); }
export async function submitNewPassword(password: string): Promise<Step> { return newPasswordStep(password); }

/** Always answers the same way, whether or not the email has an account. */
export async function forgotPassword(email: string): Promise<{ ok: boolean }> {
  if (!okEmail(String(email ?? ""))) return { ok: false };
  // The email is sent after the answer, so the answer takes as long whether or not the email has an account.
  await requestPasswordReset(String(email), "forgot", { defer: (work) => after(work) });
  return { ok: true };
}
