"use server";
/**
 * Server actions for the platform staff sign-in page. They reuse the shared steps in ../flow.ts and add one rule:
 * only staff email addresses are accepted here.
 */
import { codeStep, newPasswordStep, passwordStep, recoveryStep, type Step } from "../flow";

/** The sign-in form's step, shared with the business page. */
export type { Step } from "../flow";
const STAFF_DOMAIN = process.env.STAFF_EMAIL_DOMAIN ?? "platform.example";

/**
 * Platform staff sign-in, step 1. Only addresses on the staff email domain (STAFF_EMAIL_DOMAIN) are accepted, so
 * business accounts can't use the staff page.
 */
export async function submitPassword(email: string, password: string): Promise<Step> {
  const re = new RegExp(`^[^\\s@]+@${STAFF_DOMAIN.replace(/\./g, "\\.")}$`, "i");
  return passwordStep("staff", email, password, (em) => (re.test(em) ? undefined : `Enter an email like name@${STAFF_DOMAIN}.`));
}
/** Step 2: the authenticator code (always required for staff). */
export async function submitCode(code: string, enrolling: boolean): Promise<Step> { return codeStep(code, enrolling); }
/** Instead of step 2: a recovery code. */
export async function submitRecovery(code: string): Promise<Step> { return recoveryStep(code); }
/** Sets a new password when a temporary one must be changed at first sign-in. */
export async function submitNewPassword(password: string): Promise<Step> { return newPasswordStep(password); }
