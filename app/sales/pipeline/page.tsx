import type { Metadata } from "next";
import * as S from "@/modules/sales";
import { due } from "@/shared/format";
import { data, salesActor, seesTeam } from "../page-guard";
import { PipelineView } from "./PipelineView";

export const metadata: Metadata = { title: "Pipeline" };

/** Design: Pipeline-mel7 (board, table and follow-ups). Salespeople see their own leads; the owner sees everyone's, with owners named. */
export default async function Pipeline({ searchParams }: { searchParams: Promise<{ view?: string }> }) {
  const actor = await salesActor();
  const { view } = await searchParams;
  const p = data(await S.pipeline(actor));
  return (
    <PipelineView
      view={view === "table" || view === "follow" ? view : "board"}
      team={seesTeam(actor)}
      leads={p.leads.map((l) => ({ id: l.id, name: l.name, title: l.title, company: l.company, stage: l.stage, valueCents: l.valueCents, outcome: l.lastOutcome ? S.OUTCOME_LABEL[l.lastOutcome] : "",
        nextStep: l.nextStep, nextAt: l.nextAt ? due(l.nextAt) : "", overdue: !!l.nextAt && l.nextAt < new Date(), owner: l.ownerName ?? "You", why: l.why }))}
    />
  );
}
