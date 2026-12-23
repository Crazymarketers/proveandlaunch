/**
 * Page `/sign-up/business`. Design: flow-biz-02-onboard. Only reachable with a verified sign-up.
 * Permission checked on the server: none; needs a verified sign-up cookie.
 */
import type { Metadata } from "next";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { signupState } from "@/platform/identity/signup";
import { INDUSTRIES, TEAM_SIZES } from "@/platform/business/options";
import { SIGNUP_COOKIE } from "../cookie";
import { PENDING } from "../../flow";
import { RUN_INDUSTRIES } from "@/platform/identity/run-intake";
import { Onboard } from "./Onboard";

export const metadata: Metadata = { title: "Set up your business" };

export default async function Page() {
  const jar = await cookies();
  const st = await signupState(jar.get(SIGNUP_COOKIE)?.value);
  // Right after the last step the sign-up is used up and a pending sign-in waits for two-step setup.
  // The same component renders again, so the "is ready" screen stays put.
  const finished = !st?.verified && !!jar.get(PENDING)?.value;
  if (!st?.verified && !finished) redirect("/sign-up");
  return <Onboard industries={[...INDUSTRIES]} sizes={[...TEAM_SIZES]} runIndustries={RUN_INDUSTRIES.map((x) => ({ industry: x.industry, results: [...x.results] }))} finished={finished} />;
}
