/**
 * Page `/marketing/experiments/[experimentId]`. Permission checked on the server: `research.workspace` (via researchPage, after marketing.workspace).
 */

import type { Metadata } from "next";
import { notFound } from "next/navigation";
import * as Research from "@/products/prove/research";
import { researchPage } from "@/app/marketing/page-guard";
import { can } from "@/platform/identity/permissions";
import { LiveProgress } from "./LiveProgress";

export const metadata: Metadata = { title: "Experiment" };

/** Before the run: build, review and approve the focus group, then run. Then live progress through the run protocol, then a link to the results page. Another business's id is simply not found. */
export default async function ExperimentPage({ params }: PageProps<"/marketing/experiments/[experimentId]">) {
  const actor = await researchPage();
  const { experimentId } = await params;
  const p = await Research.progress(actor, experimentId);
  if (!p.ok) notFound();
  return <LiveProgress initial={p.data} canApprove={can(actor, "research.approve", { tenantId: actor.tenantId })} />;
}
