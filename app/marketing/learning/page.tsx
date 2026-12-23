/**
 * Page `/marketing/learning`. Permission checked on the server: `business.read_own`, then `marketing.insight` (others see the "not for you" state).
 */

import type { Metadata } from "next";
import Link from "next/link";
import { can, notEntitled } from "@/platform/identity/permissions";
import { forbidden } from "next/navigation";
import { learningPage } from "@/products/prove/learning/view";
import { requireActor } from "@/shared/security/request-context";
import { EmptyState } from "@/components/ui/States";
import { LearningView } from "./LearningView";

export const metadata: Metadata = { title: "Learning" };

/**
 * Learning: did the research hold up in the real world, and what changed because of it. Owners and the marketing
 * department (marketing.insight, checked here and again in the module). Summaries only: never a lead, call, email or rep.
 * Not on the design canvas; built from the existing business design pieces.
 */
export default async function Learning({ searchParams }: { searchParams: Promise<{ experiment?: string }> }) {
  const actor = await requireActor("business.read_own", { signIn: "/sign-in" });
  // This page belongs to Prove: a business without it gets 403.
  if (notEntitled(actor, "marketing.insight")) forbidden();
  if (!can(actor, "marketing.insight", { tenantId: actor.tenantId })) return <NotForYou />;
  const { experiment } = await searchParams;
  const r = await learningPage(actor, { experimentId: experiment || undefined });
  if (!r.ok) {
    return <EmptyState eyebrow="Learning" title="We can’t find that experiment" line="It may belong to another account, or the link is out of date." action={<Link className="btn ghost sm" href="/marketing/learning">See all experiments</Link>} />;
  }
  return <LearningView p={r.data} />;
}

function NotForYou() {
  return (
    <section className="panel empty" style={{ margin: "40px auto", maxWidth: 520 }}>
      <h1 className="h1">Learning is for marketing and the owner</h1>
      <span className="small">Your role doesn’t include this page. Ask the owner if you need something from it.</span>
      <Link className="btn lime" href="/">Back to your workspace</Link>
    </section>
  );
}
