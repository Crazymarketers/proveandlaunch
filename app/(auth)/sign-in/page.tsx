/**
 * Page `/sign-in`. Design: flow-biz-03-signin. Right after sign-up (?setup=1) the new owner goes straight to turning on two-step sign-in.
 * Permission checked on the server: none, public page (nobody is signed in yet).
 */
import type { Metadata } from "next";
import { resumeSetup } from "../flow";
import { BizSignIn } from "./BizSignIn";

export const metadata: Metadata = { title: "Sign in" };

export default async function Page({ searchParams }: PageProps<"/sign-in">) {
  const sp = await searchParams;
  const start = sp.setup ? await resumeSetup() : null;
  return <BizSignIn start={start ?? { step: "pw" }} reset={sp.reset === "1"} />;
}
