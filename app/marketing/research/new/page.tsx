/**
 * Page `/marketing/research/new`. Permission checked on the server: `research.workspace` (via researchPage, after marketing.workspace).
 */

import { can } from "@/modules/identity/permissions";
import type { Metadata } from "next";
import * as Research from "@/modules/research";
import { modelByKey, RESEARCH_MODELS } from "@/modules/research/models";
import { researchPage } from "@/app/marketing/page-guard";
import { NewExperiment } from "./NewExperiment";

export const metadata: Metadata = { title: "New experiment" };

/** New experiment: brief, audience, inputs, personas, cost, run. Design: the "Start a test" step of flow-client-05-ideas, grown into steps. */
export default async function NewExperimentPage({ searchParams }: PageProps<"/marketing/research/new">) {
  const actor = await researchPage();
  const sp = await searchParams;
  const model = modelByKey(typeof sp.model === "string" ? sp.model : null) ?? RESEARCH_MODELS[0];
  const lim = await Research.workspaceLimits(actor);
  if (!lim.ok) throw new Error("research read refused"); // the error boundary shows the error state
  return <NewExperiment model={model} models={[...RESEARCH_MODELS]} limits={lim.data} consentPath={actor.role === "owner" ? "/app/research/consent" : "/marketing/consent"}
    canApprove={can(actor, "research.approve", { tenantId: actor.tenantId })} />;
}
