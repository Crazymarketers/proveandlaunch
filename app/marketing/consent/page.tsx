/**
 * Page `/marketing/consent`. Permission checked on the server: `business.read_own`, then `research.workspace` to accept.
 */

import type { Metadata } from "next";
import { ConsentScreen } from "@/components/research/ConsentScreen";
import { can, notEntitled } from "@/platform/identity/permissions";
import { forbidden } from "next/navigation";
import { requireActor } from "@/shared/security/request-context";
import { safeNext } from "@/app/app/research/consent/next";

export const metadata: Metadata = { title: "AI simulation disclaimer" };

/** First-run consent for the marketing roles. Same screen and server rules as /app/research/consent; its own server check. */
export default async function Page({ searchParams }: { searchParams: Promise<{ next?: string | string[] }> }) {
  const next = safeNext((await searchParams).next, "/marketing");
  const me = await requireActor("business.read_own", { signIn: "/sign-in" });
  // This page belongs to Prove: a business without it gets 403.
  if (notEntitled(me, "research.workspace")) forbidden();
  const actor = can(me, "research.workspace", { tenantId: me.tenantId }) ? me : null;
  return <ConsentScreen actor={actor} next={next} self="/marketing/consent" />;
}
