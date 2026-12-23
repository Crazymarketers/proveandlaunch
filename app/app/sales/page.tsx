/**
 * Page `/app/sales`. Permission checked on the server: `business.settings` (via ownerPage: a signed-in business member, then this permission; others see the "Only the owner" state).
 */

import type { Metadata } from "next";
import { PartLink as Link } from "@/components/parts/PartLink";
import { OwnerOnly } from "@/components/business/OwnerOnly";
import * as S from "@/products/launch/sales";
import { shortDate } from "@/shared/format";
import { ownerPage } from "../owner";
import { SalesView } from "./SalesView";

export const metadata: Metadata = { title: "Sales" };

/** Design: flow-biz-07-sales. Who is moving the pipeline, what buyers say, and every deal. */
export default async function Sales() {
  const actor = await ownerPage("business.settings", "launch");
  if (!actor) return <OwnerOnly />;
  const r = await S.teamSales(actor);
  if (!r.ok) throw new Error(r.error);
  const d = r.data;
  const money = (c: number) => "$" + Math.round(c / 100).toLocaleString("en-US");
  return (
    <>
      <div className="ph"><div className="ph-l"><span className="eyebrow">Your team</span><h1 className="display d-m">Sales</h1><p className="lede">How the pipeline is moving and who is moving it.</p></div>
        <div className="ph-r"><Link className="btn ghost" href="/app/sales/setup">Sales setup</Link><Link className="btn ghost" href="/sales">Open the sales app</Link>{d.deals.length > 0 && <Link className="btn ghost" href="/app/team?invite=1">Invite a salesperson</Link>}</div></div>
      {!d.deals.length ? (
        <section className="panel empty">
          <h2 className="h2">No sales yet</h2>
          <span className="small" style={{ maxWidth: 420 }}>Invite a salesperson to start finding buyers. Their deals and calls show up here.</span>
          <Link className="btn lime" href="/app/team?invite=1">Invite a salesperson</Link>
        </section>
      ) : (
        <SalesView
          team={d.team.map((t) => ({ id: t.id, name: t.name, accounts: t.accounts, open: t.open, value: money(t.openValueCents), won: t.won }))}
          tags={d.tags.map((t) => ({ label: t.label, count: t.count }))}
          deals={d.deals.map((x) => ({ id: x.id, name: x.name, company: x.company, owner: x.owner, ownerId: x.ownerId, stage: x.stageLabel, closes: x.next ? shortDate(x.next) : "—", value: x.valueCents ? money(x.valueCents) : "—" }))}
          stages={S.STAGES.map((s) => S.STAGE_LABEL[s])}
        />
      )}
    </>
  );
}
