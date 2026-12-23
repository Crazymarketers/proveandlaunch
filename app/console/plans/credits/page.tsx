/**
 * Page `/console/plans/credits`. Permission checked on the server: `plans.manage`.
 */

import type { Metadata } from "next";
import Link from "next/link";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { businesses, creditCheck, creditMovements, monthRange, priceBook } from "@/platform/admin/console";
import { money, monthLong, num, when } from "@/shared/format";
import { EmptyState } from "@/components/ui";

export const metadata: Metadata = { title: "Credit balances" };

/** Design: flow-sa-09-platcredits. Read-only: changes happen on the business page (Adjust). */
export default async function Credits() {
  const actor = await requireActor("plans.manage");
  const d = await withPlatform({ userId: actor.userId }, async (q) => {
    const pb = await priceBook(q);
    const list = await businesses(q);
    const mv = await creditMovements(q, 6);
    const chk = await creditCheck(q);
    return { pb, list, mv, chk };
  });
  const { pb, list, mv, chk } = d;
  const month = monthLong(monthRange(0)[0]);
  const bal = list.reduce((a, b) => a + b.balance, 0), used = list.reduce((a, b) => a + b.used, 0);
  const balanced = chk.opening + chk.added - chk.used === chk.closing;
  const kp = [
    ["Credits in wallets", num(bal), `${money(bal * pb.unit)} owed as service`], [`Used in ${month}`, num(used), money(used * pb.unit)],
    ["Running low", String(list.filter((b) => b.status === "Low balance").length), "under 1,000 credits"], ["Over their seats", String(list.filter((b) => b.users > b.seats).length), "businesses"],
  ];
  return (
    <>
      <nav className="crumbs" aria-label="Breadcrumb"><Link href="/console/plans">Plans &amp; pricing</Link></nav>
      <div className="ph"><div className="ph-l"><span className="eyebrow">Credits</span><h1 className="display d-m">Credit balances</h1><p className="lede">Credits in every wallet, and what moved.</p></div></div>
      <div className="kpis k4">{kp.map(([l, v, s]) => <div className="kpi" key={l}><span className="eyebrow">{l}</span><b>{v}</b><span className="delta">{s}</span></div>)}</div>
      <h2 className="h2">Wallets</h2>
      {list.length ? (
        <div className="tbl-wrap" role="region" aria-label="Wallets" tabIndex={0}><table className="tbl"><thead><tr><th>Business</th><th>Plan</th><th className="r">Balance</th><th className="r">Used in {month}</th><th className="r">Days left</th><th>How full</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>
          {list.map((b) => {
            const days = b.used ? Math.round(b.balance / (b.used / 30)) : 0;
            return (<tr key={b.id}><td><Link href={`/console/businesses/${b.id}`}>{b.name}</Link></td><td>{b.plan}</td><td className="r num"><b>{num(b.balance)}</b></td><td className="r num">{num(b.used)}</td>
              <td className="r num">{b.used ? String(days) : "—"}</td>
              <td style={{ minWidth: 150 }}><div className={"bar" + (b.balance < 1000 ? " alert" : "")} aria-label={b.used ? `About ${days} days of credits` : "No usage yet"} role="img"><span style={{ width: `${Math.min(100, Math.round((days / 90) * 100))}%` }}></span></div></td>
              <td className="acts"><Link className="btn ghost sm" href={`/console/businesses/${b.id}`} aria-label={`Adjust credits for ${b.name}`}>Adjust</Link></td></tr>);
          })}
        </tbody></table></div>
      ) : <EmptyState title="No wallets yet" line="Each business gets a wallet when it’s created." />}
      <div className="split">
        <section className="panel"><div className="panel-h"><h2 className="h2">Latest movements</h2></div>
          {mv.length ? (
            <div className="tbl-wrap" style={{ border: 0 }} role="region" aria-label="Latest movements" tabIndex={0}><table className="tbl"><thead><tr><th>Business</th><th>What</th><th>Reason</th><th className="r">Credits</th><th>When</th></tr></thead><tbody>
              {mv.map((m) => <tr key={m.id}><td>{m.business}</td><td>{m.what}</td><td className="muted">{m.reason}</td><td className="r num">{(m.credits > 0 ? "+" : m.credits < 0 ? "−" : "") + num(Math.abs(m.credits))}</td><td className="small muted">{when(m.at)}</td></tr>)}
            </tbody></table></div>
          ) : <div className="pad small muted">No credits have been added or removed by hand yet.</div>}
        </section>
        <section className="panel"><div className="panel-h"><h2 className="h2">{month} check</h2><span className={"st " + (balanced ? "ok" : "bad")}>{balanced ? "Balanced" : "Doesn’t add up"}</span></div><div className="pad">
          {[["Opening balance", num(chk.opening)], ["Bought and added", "+" + num(chk.added)], ["Used", "−" + num(chk.used)], ["Closing balance", num(chk.closing)], ["Partner invoices matched", "From go-live"]].map(([l, v]) =>
            <div className="kv" key={l}><span>{l}</span><b className="num">{v}</b></div>)}
        </div></section>
      </div>
    </>
  );
}
