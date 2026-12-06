import type { Metadata } from "next";
import { BizSignIn } from "../sign-in/BizSignIn";

export const metadata: Metadata = { title: "Sign in to Sales" };

/**
 * Page `/sales-sign-in`. Design: flow-sales-signin (3.1). The same sign-in as `/sign-in` (password, two-step code,
 * recovery codes, temporary-password change), with the sales headline. Signed-out visits to the sales app land here.
 */
export default async function Page({ searchParams }: PageProps<"/sales-sign-in">) {
  const sp = await searchParams;
  return <BizSignIn start={{ step: "pw" }} reset={sp.reset === "1"} sales />;
}
