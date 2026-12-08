import type { Metadata } from "next";
import { notFound } from "next/navigation";
import * as S from "@/modules/sales";
import { when } from "@/shared/format";
import { data, salesActor } from "../../page-guard";
import { CompanyView } from "./CompanyView";

export const metadata: Metadata = { title: "Company" };

/** Design: flow-sales-company (approved). Facts, why now, and the people there, hidden until revealed. */
export default async function Company({ params }: { params: Promise<{ id: string }> }) {
  const actor = await salesActor();
  const { id } = await params;
  const d = data(await S.companyDetail(actor, id));
  if (!d) notFound();
  const lists = data(await S.lists(actor)).map((l) => ({ id: l.id, name: l.name }));
  const c = d.company;
  return (
    <CompanyView
      company={{ id: c.id, name: c.name, industry: c.industry, city: c.city, staff: `${c.staff} staff`, refreshed: when(c.refreshedAt),
        facts: [["Website", c.website ?? "—"], ["Founded", c.founded ? String(c.founded) : "—"], ["Locations", c.locations ?? "—"], ["Staff", String(c.staff)], ["Yearly revenue", c.revenueBand ? `${c.revenueBand} (estimate)` : "—"]],
        signals: c.signals.map((s) => [s.text, s.when]) }}
      people={d.people.map((p) => ({ id: p.id, name: p.name, title: p.title, email: p.verified ? p.email : p.emailMasked, phone: p.verified ? (p.phone ?? "—") : (p.phoneMasked ?? "—"),
        state: p.verified === null ? "hidden" : p.verified ? "ok" : "none", isLead: p.isLead }))}
      lists={lists}
    />
  );
}
