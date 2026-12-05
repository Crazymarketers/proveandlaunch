"use server";
import { codeStep, newPasswordStep, passwordStep, recoveryStep, type Step } from "../flow";

export type { Step } from "../flow";
const STAFF_DOMAIN = process.env.STAFF_EMAIL_DOMAIN ?? "platform.example";

export async function submitPassword(email: string, password: string): Promise<Step> {
  const re = new RegExp(`^[^\\s@]+@${STAFF_DOMAIN.replace(/\./g, "\\.")}$`, "i");
  return passwordStep("staff", email, password, (em) => (re.test(em) ? undefined : `Enter an email like name@${STAFF_DOMAIN}.`));
}
export async function submitCode(code: string, enrolling: boolean): Promise<Step> { return codeStep(code, enrolling); }
export async function submitRecovery(code: string): Promise<Step> { return recoveryStep(code); }
export async function submitNewPassword(password: string): Promise<Step> { return newPasswordStep(password); }
