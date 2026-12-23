/**
 * Page `/sign-up`. Design: flow-biz-01-signup. A reload keeps the step: the sign-up cookie says how far they got.
 * Permission checked on the server: none, public page.
 */
import type { Metadata } from "next";
import { cookies } from "next/headers";
import { signupState } from "@/platform/identity/signup";
import { SIGNUP_COOKIE } from "./cookie";
import { SignUp } from "./SignUp";

export const metadata: Metadata = { title: "Create your account" };

export default async function Page({ searchParams }: { searchParams: Promise<{ ref?: string; reseller?: string }> }) {
  const st = await signupState((await cookies()).get(SIGNUP_COOKIE)?.value);
  // `?ref=CODE`: a referral link (BetaSMS spec phase 2). Only the shape is checked here; the code itself when the business is made.
  // `?reseller=CODE`: a reseller's link (phase 3), checked the same way.
  const { ref, reseller } = await searchParams;
  const shape = (v: unknown) => (typeof v === "string" && /^[A-Za-z0-9]{8}$/.test(v) ? v : null);
  return <SignUp start={st ? (st.verified ? { step: "d" } : { step: "c", email: st.email }) : { step: "f" }} referral={shape(ref)} reseller={shape(reseller)} />;
}
