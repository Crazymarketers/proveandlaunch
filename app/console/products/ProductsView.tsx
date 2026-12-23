/**
 * Console products and partners view: which businesses use which products, and each partner's health. Partner names
 * appear here because this is the platform console only.
 *
 * Products (2026-12-08): Prove (test ideas), Launch (sales), Run (AI agents) and the SMS add-on (texting inside Launch
 * or Run). Each column shows the brand name with the plain words people use for it. The server refuses SMS without
 * Launch or Run, and the message shows as a toast.
 */
"use client";
import Link from "next/link";
import { useState } from "react";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { useRun } from "@/components/console/useRun";
import type { BizStatus } from "@/platform/admin/console";
import { money } from "@/shared/format";
import { setProduct } from "../actions";
import { statusCls } from "../businesses/BusinessesView";
import { PRODUCTS, PRODUCT_INFO, type Product, type Products } from "@/platform/identity/entitlements";

/** What the products page passes in. */
export type ProductsProps = {
  businesses: { id: string; name: string; owner: string; plan: string; status: BizStatus; products: Products }[];
  partners: { key: string; name: string; pillar: string; usedFor: string; seenAs: string; keyType: string; calls: string; cost: number; status: string }[];
};
const PILLARS = ["All", "Sales data", "Voice", "AI", "Marketing", "Research engine", "Assistant"];
/** The status dot class for a partner's health. */
export const partnerCls = (s: string) => "st " + (s === "Healthy" ? "ok" : s === "Paused" ? "off" : s === "Errors" ? "bad" : "warn");

/** Renders products and partners. */
export function ProductsView({ businesses, partners }: ProductsProps) {
  const { run, fire } = useRun();
  const { ask, dialog } = useConfirm();
  const [tab, setTab] = useState<"co" | "pt">("co");
  const [pf, setPf] = useState("All");
  const [pq, setPq] = useState("");
  const q = pq.trim().toLowerCase();
  const pts = partners.filter((p) => (pf === "All" || p.pillar === pf) && (!q || `${p.name} ${p.usedFor}`.toLowerCase().includes(q)));

  const toggle = (b: ProductsProps["businesses"][number], key: Product, name: string) => {
    if (!b.products[key]) return fire(setProduct({ tenantId: b.id, product: key, on: true }));
    // Turning SMS off stops texts; the business keeps its registration and numbers.
    ask({ title: `Turn off ${name} for ${b.name}?`, description: "Their people lose those pages straight away. Their data is kept.", verb: "Turn off", danger: true, needReason: true },
      (reason) => run(setProduct({ tenantId: b.id, product: key, on: false, reason })));
  };

  return (
    <>
      <div className="ph"><div className="ph-l"><span className="eyebrow">Catalogue</span><h1 className="display d-m">Products &amp; partners</h1>
        <p className="lede">Turn products on for each business, and manage the partners behind them. Businesses never see partner names.</p></div>
        <div className="ph-r"><Link className="btn lime" href="/console/businesses/new">Create a business</Link></div></div>
      <div className="tabs" role="tablist" aria-label="Catalogue">
        {([["co", "Businesses", businesses.length], ["pt", "Partners", partners.length]] as const).map(([k, l, n]) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} className={"tab" + (tab === k ? " on" : "")} onClick={() => setTab(k)}>{l} <span className="num">{n}</span></button>))}
      </div>

      {tab === "co" && (businesses.length ? (
        <div className="tbl-wrap" role="region" aria-label="Products by business" tabIndex={0}><table className="tbl"><thead><tr><th>Business</th><th>Plan</th>{PRODUCTS.map((k) => <th key={k}>{PRODUCT_INFO[k].name} · {PRODUCT_INFO[k].plain}</th>)}<th>Departments switched on</th><th>Status</th></tr></thead><tbody>
          {businesses.map((b) => (
            <tr key={b.id}><td><Link href={`/console/businesses/${b.id}`}>{b.name}</Link><small>{b.owner}</small></td><td>{b.plan}</td>
              {PRODUCTS.map((k) => <td key={k}><button type="button" className={"toggle" + (b.products[k] ? " on" : "")} role="switch" aria-checked={!!b.products[k]} aria-label={`${PRODUCT_INFO[k].name} (${PRODUCT_INFO[k].plain}) for ${b.name}`} onClick={() => toggle(b, k, PRODUCT_INFO[k].name)}></button></td>)}
              <td>{[b.products.prove && "Research, Marketing", b.products.launch && "Sales", b.products.run && "AI agents", b.products.sms && "Texting"].filter(Boolean).join(", ") || "None"}</td><td><span className={statusCls(b.status)}>{b.status}</span></td></tr>))}
        </tbody></table></div>
      ) : (
        <section className="panel empty"><h2 className="h2">No businesses yet</h2><span className="small">Create the first one to choose its products.</span><Link className="btn lime" href="/console/businesses/new">Create a business</Link></section>
      ))}

      {tab === "pt" && (
        <div className="stack">
          <div className="row between">
            <div className="seg" role="group" aria-label="Partner type">{PILLARS.map((p) => <button key={p} type="button" className={pf === p ? "on" : ""} aria-pressed={pf === p} onClick={() => setPf(p)}>{p}</button>)}</div>
            <input className="input" style={{ maxWidth: 260 }} type="search" autoComplete="off" placeholder="Search partners" aria-label="Search partners" value={pq} onChange={(e) => setPq(e.target.value)} />
          </div>
          {pts.length ? (
            <div className="tbl-wrap" role="region" aria-label="Partners" tabIndex={0}><table className="tbl"><thead><tr><th>Partner</th><th>Used for</th><th>Businesses see</th><th>Access</th><th className="r">Calls, 24 h</th><th className="r">Cost</th><th>Status</th></tr></thead><tbody>
              {pts.map((p) => (
                <tr key={p.key}><td><Link href={`/console/integrations/${p.key}`}>{p.name}</Link><small>{p.pillar}</small></td><td>{p.usedFor}</td><td><span className="tag ink">{p.seenAs}</span></td><td>{p.keyType}</td>
                  <td className="r num">{p.calls}</td><td className="r num">{p.cost ? money(p.cost) : "—"}</td><td><span className={partnerCls(p.status)}>{p.status}</span></td></tr>))}
            </tbody></table></div>
          ) : (
            <div className="panel empty"><b className="h2">No partner matches</b><span className="small">Clear the search or pick another type.</span>
              <button type="button" className="btn ghost sm" onClick={() => { setPq(""); setPf("All"); }}>Clear filters</button></div>
          )}
        </div>
      )}
      {dialog}
    </>
  );
}
