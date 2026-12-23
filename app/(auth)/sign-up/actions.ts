/**
 * Server actions for self-serve business sign-up: details, then a code emailed to prove the address. The pending
 * sign-up lives in an HttpOnly cookie so the page never holds the token.
 */
"use server";
import { cookies } from "next/headers";
import { startSignup, verifySignupCode, resendSignupCode, signupState, SIGNUP } from "@/platform/identity/signup";
import { requestMeta } from "@/shared/security/request-context";

import { REFERRAL_COOKIE, RESELLER_COOKIE, SIGNUP_COOKIE } from "./cookie";

/** Where the sign-up form is: the form (with field errors), the email code, expired, or done. */
export type SignupStep =
  | { step: "f"; en?: string; ee?: string; ep?: string }
  | { step: "c"; email: string; ec?: string; sentT?: string }
  | { step: "x" }
  | { step: "d" };

async function token() { return (await cookies()).get(SIGNUP_COOKIE)?.value; }

/** Starts a business sign-up and emails a code. The pending sign-up is kept in an HttpOnly cookie, not in the page. */
export async function submitSignup(name: string, email: string, password: string, ref?: string | null, reseller?: string | null): Promise<SignupStep> {
  const meta = await requestMeta();
  const r = await startSignup({ name: String(name ?? ""), email: String(email ?? ""), password: String(password ?? "").slice(0, 1024), ip: meta.ip });
  switch (r.status) {
    case "invalid": return { step: "f", en: r.errors.name, ee: r.errors.email, ep: r.errors.password };
    case "limited": return { step: "f", ee: "Several accounts were started from this network in the last hour. Try again later." };
    case "code_sent":
      (await cookies()).set(SIGNUP_COOKIE, r.token, { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: SIGNUP.flowHours * 3600 });
      // A referral code from the link travels with the sign-up and is checked when the business is made.
      if (typeof ref === "string" && /^[A-Za-z0-9]{8}$/.test(ref))
        (await cookies()).set(REFERRAL_COOKIE, ref.toUpperCase(), { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: SIGNUP.flowHours * 3600 });
      // Same for a reseller's code (phase 3): the new business will buy SMS credits from that reseller.
      if (typeof reseller === "string" && /^[A-Za-z0-9]{8}$/.test(reseller))
        (await cookies()).set(RESELLER_COOKIE, reseller.toUpperCase(), { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: SIGNUP.flowHours * 3600 });
      return r.mailFailed
        ? { step: "c", email: String(email).trim().toLowerCase(), ec: "We couldn’t email your code just now. Wait a minute, then send a new code." }
        : { step: "c", email: String(email).trim().toLowerCase() };
  }
}

const gone: SignupStep = { step: "f", ee: "That took too long, so we stopped for safety. Start again." };

/** Checks the emailed code and creates the account. */
export async function submitCode(code: string): Promise<SignupStep> {
  const t = await token();
  const st = await signupState(t);
  if (!t || !st) return gone;
  switch (await verifySignupCode(t, String(code ?? ""))) {
    case "ok": return { step: "d" };
    case "invalid": return { step: "c", email: st.email, ec: "Enter all 6 digits from the email." };
    case "wrong": return { step: "c", email: st.email, ec: "That code didn’t match. Check the latest email, or send a new code." };
    case "locked": return { step: "c", email: st.email, ec: "Too many codes didn’t match. Send a new code to try again." };
    case "expired": return { step: "c", email: st.email, ec: "That code has expired. Send a new code." };
    case "gone": return gone;
  }
}

/** Sends a new code (rate limited by the identity module). */
export async function sendNewCode(): Promise<SignupStep> {
  const t = await token();
  const st = await signupState(t);
  if (!t || !st) return gone;
  switch (await resendSignupCode(t)) {
    case "ok": return { step: "c", email: st.email, sentT: "New code sent." };
    case "wait": return { step: "c", email: st.email, sentT: "Wait a few seconds, then send a new code." };
    case "limit": return { step: "c", email: st.email, sentT: "You’ve asked for several codes. Change email to start again." };
    case "verified": return { step: "d" };
    case "mail_failed": return { step: "c", email: st.email, sentT: "We couldn’t email a new code just now. Try again in a minute." };
    case "gone": return gone;
  }
}
