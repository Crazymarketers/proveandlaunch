/**
 * Page `/sign-up`. Design: flow-biz-01-signup. A reload keeps the step: the sign-up cookie says how far they got.
 * Permission checked on the server: none, public page.
 */
import type { Metadata } from "next";
import { cookies } from "next/headers";
import { signupState } from "@/modules/identity/signup";
import { SIGNUP_COOKIE } from "./cookie";
import { SignUp } from "./SignUp";

export const metadata: Metadata = { title: "Create your account" };

export default async function Page({ searchParams }: { searchParams: Promise<{ ref?: string }> }) {
  const st = await signupState((await cookies()).get(SIGNUP_COOKIE)?.value);
  // `?ref=CODE`: a referral link (BetaSMS spec phase 2). Only the shape is checked here; the code itself when the business is made.
  const ref = (await searchParams).ref;
  return <SignUp start={st ? (st.verified ? { step: "d" } : { step: "c", email: st.email }) : { step: "f" }} referral={typeof ref === "string" && /^[A-Za-z0-9]{8}$/.test(ref) ? ref : null} />;
}
