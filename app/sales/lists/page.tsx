import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import * as S from "@/modules/sales";
import { ago } from "@/shared/format";
import { data, salesActor } from "../page-guard";
import { ListsView } from "./ListsView";

export const metadata: Metadata = { title: "Prospect lists" };
const SOURCE: Record<string, [string, string]> = { search: ["From search", "tag"], owner: ["Shared by owner", "tag"], ads: ["From ads", "tag ink"], idea: ["From idea test", "tag lime"] };

/** Design: Prospects-lists. People added from search, ads or the owner, with the reason each one matches. */
export default async function Lists({ searchParams }: { searchParams: Promise<{ list?: string }> }) {
  const actor = await salesActor();
  const { list } = await searchParams;
  const all = data(await S.lists(actor));
  const picked = list ?? all[0]?.id;
  const cur = picked ? data(await S.listMembers(actor, picked)) : null;
  if (list && !cur) notFound();
  const people = all.reduce((a, l) => a + l.people, 0);
  const members = cur?.members ?? [];
  const leads = members.filter((m) => m.leadId).length;
  const revealed = members.filter((m) => m.verified !== null);
  return (
    <div className="stack s20">
      <ListsView
        lists={all.map((l) => ({ id: l.id, name: l.name, why: l.why || "Added from prospect search", src: SOURCE[l.source]?.[0] ?? "From search", srcCls: SOURCE[l.source]?.[1] ?? "tag",
          people: l.people, companies: l.companies, ref: ago(l.createdAt), on: l.id === cur?.list.id }))}
        cur={cur ? { id: cur.list.id, name: cur.list.name, why: cur.list.why || "Added from prospect search" } : null}
        rows={members.filter((m) => m.contactId).map((m) => ({ contactId: m.contactId!, name: m.name!, title: m.title ?? "", company: m.company, why: m.why ? `Matched: ${m.why}` : m.city,
          contact: m.verified === true ? (m.email ?? "Verified") : m.verified === false ? "Email not verified" : (m.emailMasked ?? "Not revealed yet"), leadId: m.leadId, needsReview: m.verified === false }))}
        companiesOnly={members.filter((m) => !m.contactId).map((m) => ({ id: m.companyId, name: m.company, city: m.city, why: m.why }))}
        kpis={[
          ["People in your lists", String(people), `across ${all.length} ${all.length === 1 ? "list" : "lists"}`],
          ["New this week", String(all.filter((l) => l.thisWeek).reduce((a, l) => a + l.people, 0)), "added to lists"],
          ["Already your leads", String(leads), cur ? `in “${cur.list.name}”` : "—"],
          ["Verified contacts", revealed.length ? `${Math.round((revealed.filter((m) => m.verified).length / revealed.length) * 100)}%` : "—", "emails checked before you call"],
        ]}
      />
      {!all.length && (
        <section className="panel empty">
          <span className="eyebrow">No lists yet</span>
          <h2 className="h2">Your lists show up here</h2>
          <span className="small" style={{ maxWidth: 440 }}>Lists come from prospect search, your owner and ad campaigns. Each person comes with the reason they match.</span>
          <Link className="btn" href="/sales">Back to my day</Link>
        </section>
      )}
    </div>
  );
}
