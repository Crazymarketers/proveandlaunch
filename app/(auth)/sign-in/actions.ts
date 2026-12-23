/**
 * Server actions for the business sign-in (`/sign-in` and `/sales-sign-in`). Thin wrappers over the shared steps
 * in ../flow.ts, so the business and staff pages can never drift apart on how a password, code or reset is checked.
 */
"use server";
import { after } from "next/server";
import { codeStep, newPasswordStep, passwordStep, recoveryStep, type Step } from "../flow";
import { requestPasswordReset } from "@/platform/identity/password-reset";
import { okEmail } from "@/platform/identity/signup";
import { parseLogin } from "@/platform/identity/staff-logins";

/** The sign-in form's step, shared with the staff page. */
export type { Step } from "../flow";

/** Business sign-in, step 1: a work email, or a username the owner or platform made for someone without email. */
export async function submitPassword(email: string, password: string): Promise<Step> {
  // A work email, or the username someone made for you.
  return passwordStep("business", email, password, (em) => (okEmail(em) || parseLogin(em)?.kind === "username" ? undefined : "Enter your work email or username."));
}
/** Step 2: the authenticator code. */
export async function submitCode(code: string, enrolling: boolean): Promise<Step> { return codeStep(code, enrolling); }
/** Instead of step 2: a recovery code. */
export async function submitRecovery(code: string): Promise<Step> { return recoveryStep(code); }
/** Sets a new password when a temporary one must be changed at first sign-in. */
export async function submitNewPassword(password: string): Promise<Step> { return newPasswordStep(password); }

/** Always answers the same way, whether or not the email has an account. */
export async function forgotPassword(email: string): Promise<{ ok: boolean }> {
  if (!okEmail(String(email ?? ""))) return { ok: false };
  // The email is sent after the answer, so the answer takes as long whether or not the email has an account.
  await requestPasswordReset(String(email), "forgot", { defer: (work) => after(work) });
  return { ok: true };
}
