import type { Metadata } from "next";
import { notFound } from "next/navigation";
import * as S from "@/modules/sales";
import { due, whenWithTime } from "@/shared/format";
import { data, salesActor, seesTeam } from "../../page-guard";
import { LeadView } from "./LeadView";

export const metadata: Metadata = { title: "Lead" };

/** Design: Lead-z369. Contact, why now, next step, history, and logging calls with outcome tags. */
export default async function Lead({ params }: { params: Promise<{ id: string }> }) {
  const actor = await salesActor();
  const { id } = await params;
  const d = data(await S.leadDetail(actor, id));
  if (!d) notFound();
  const team = seesTeam(actor) ? data(await S.sellers(actor)) : [];
  const l = d.lead;
  return (
    <LeadView
      lead={{ id: l.id, name: l.name, title: l.title, company: l.company, city: l.city, email: l.email, phone: l.phone, stage: l.stage, valueCents: l.valueCents,
        nextStep: l.nextStep, nextAt: l.nextAt ? due(l.nextAt) : "", overdue: !!l.nextAt && l.nextAt < new Date(), owner: d.ownerName, ownerId: l.ownerId,
        lastOutcome: l.lastOutcome ? S.OUTCOME_LABEL[l.lastOutcome] : "", size: d.company ? `${d.company.staff} staff · ${d.company.sizeBand}` : "—",
        signals: d.company?.signals.map((s) => `${s.text} · ${s.when}`) ?? [], website: d.company?.website ?? null }}
      history={d.activity.map((a) => ({ id: a.id, when: whenWithTime(a.at), text: [S.KIND_LABEL[a.kind] ?? a.kind, a.outcome ? S.OUTCOME_LABEL[a.outcome] : "", a.notes].filter(Boolean).join(" · "), by: a.by }))}
      outcomes={S.OUTCOMES.map((o) => [o, S.OUTCOME_LABEL[o]])}
      team={team}
    />
  );
}
