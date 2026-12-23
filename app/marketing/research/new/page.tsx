/**
 * Page `/marketing/research/new`. Permission checked on the server: `research.workspace` (via researchPage, after marketing.workspace).
 */

import { can } from "@/platform/identity/permissions";
import type { Metadata } from "next";
import * as Research from "@/products/prove/research";
import * as Disclaimer from "@/products/prove/disclaimer";
import { modelByKey, modelByType, RESEARCH_MODELS } from "@/products/prove/research/models";
import { researchPage } from "@/app/marketing/page-guard";
import { NewExperiment } from "./NewExperiment";

export const metadata: Metadata = { title: "New experiment" };

/** New experiment: brief, audience, inputs, personas, cost, run. Design: the "Start a test" step of flow-client-05-ideas, grown into steps. */
export default async function NewExperimentPage({ searchParams }: PageProps<"/marketing/research/new">) {
  const actor = await researchPage();
  const sp = await searchParams;
  // ?from=<experiment id>: start again from an earlier experiment's brief, audience and inputs (own business only).
  const from = typeof sp.from === "string" ? await Research.experimentForEditing(actor, sp.from) : null;
  const saved = from?.ok ? from.data : null;
  const model = (saved && modelByType(saved.modelType)) || modelByKey(typeof sp.model === "string" ? sp.model : null) || RESEARCH_MODELS[0];
  const lim = await Research.workspaceLimits(actor);
  if (!lim.ok) throw new Error("research read refused"); // the error boundary shows the error state
  // Asked before anything is typed: the AI simulation notice is accepted here, in place, never on another page.
  const consent = await Disclaimer.consentStatus(actor);
  if (!consent.ok) throw new Error("research read refused");
  return <NewExperiment model={model} models={[...RESEARCH_MODELS]} limits={lim.data} consent={{ required: consent.data.required, version: consent.data.version, changed: consent.data.acceptedVersion !== null }}
    canApprove={can(actor, "research.approve", { tenantId: actor.tenantId })}
    start={saved ? { brief: saved.brief, audience: saved.audience, inputs: saved.inputs } : undefined} />;
}
