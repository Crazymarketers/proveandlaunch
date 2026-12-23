/**
 * Page `/console/plans/providers`. Super admin only (plans.manage): what each data, calling, email and AI provider charges us, and what a waterfall (ask providers in order until one has the answer) costs per lookup and per success, set against the worst margin the price book gives on any plan. Provider names appear here and nowhere a business can see (Rule 4). Loading and errors use the console's shared states; anyone without plans.manage is turned away by requireActor.
 * Permission checked on the server: `plans.manage`.
 */
import type { Metadata } from "next";
import Link from "next/link";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { priceBook, providerCosts } from "@/platform/admin/console";
import { THIN_MARGIN, creditSources, margin } from "@/platform/admin/pricing-math";
import { EmptyState } from "@/components/ui";

export const metadata: Metadata = { title: "Provider costs" };

const c = (cents: number) => (cents >= 100 ? `$${(cents / 100).toFixed(2)}` : `${cents.toFixed(cents < 1 ? 2 : 1)}¢`);
const pct = (n: number) => `${Math.round(n * 100)}%`;
const tone = (m: number | null) => (m == null ? "" : m < 0 ? "bad" : m < THIN_MARGIN ? "warn" : "ok");

export default async function ProviderCosts() {
  const actor = await requireActor("plans.manage");
  const { pc, pb } = await withPlatform({ userId: actor.userId }, async (q) => ({ pc: await providerCosts(q), pb: await priceBook(q) }));
  const sources = creditSources(pb.unit, pb.plans);
  const worstNet = sources.length ? Math.min(...sources.map((s) => s.net)) : 0;
  const worstName = sources.find((s) => s.net === worstNet)?.name ?? "";
  return (
    <>
      <nav className="crumbs" aria-label="Breadcrumb"><Link href="/console/plans">Plans &amp; pricing</Link></nav>
      <div className="ph"><div className="ph-l"><span className="eyebrow">Price book</span><h1 className="display d-m">Provider costs</h1>
        <p className="lede">What each partner charges us, and what a lookup costs when we ask several in turn. Only platform staff see partner names.</p></div>
        <div className="ph-r"><Link className="btn lime" href="/console/plans">Edit prices</Link></div></div>

      <h2 className="h2">Waterfalls</h2>
      <p className="small muted">Cost per success is what the business&rsquo;s credits must cover: every partner asked along the way, divided by the share of lookups that end with an answer. The margin uses {worstName}, where a credit earns least ({(worstNet * 100).toFixed(2)}¢ after Stripe).</p>
      {pc.routes.length ? pc.routes.map((r) => {
        const op = pb.ops.find((o) => o.key === r.opKey);
        const mExp = op ? margin({ credits: op.credits, cost: r.perSuccess.expected / 100 }, { net: worstNet }) : null;
        const mWorst = op ? margin({ credits: op.credits, cost: r.perSuccess.worst / 100 }, { net: worstNet }) : null;
        return (
          <section className="panel" key={r.route}><div className="panel-h"><h3 className="h2">{r.name}</h3>
            <span className="small muted">{op ? `${op.credits} credits` : "Not in the price book"} · {pct(r.successRate)} found</span></div>
            <div className="tbl-wrap" style={{ border: 0 }} role="region" aria-label={`${r.name} waterfall`} tabIndex={0}><table className="tbl"><thead><tr>
              <th>Step</th><th>Partner</th><th>What they charge for</th><th className="r">Asked</th><th className="r">Charges us</th><th className="r">Price, typical</th><th className="r">Price, worst</th></tr></thead><tbody>
              {r.steps.map((s, i) => <tr key={i}><td className="num">{i + 1}</td><td className="nm">{s.provider}</td><td>{s.label}</td><td className="r num">{pct(s.asked)}</td><td className="r num">{pct(s.charged)}</td>
                <td className="r num">{c(s.expected)}</td><td className="r num">{c(s.worst)}</td></tr>)}
              <tr><td></td><td className="nm" colSpan={4}>Per lookup</td><td className="r num">{c(r.perLookup.expected)}</td><td className="r num">{c(r.perLookup.worst)}</td></tr>
              <tr><td></td><td className="nm" colSpan={4}><b>Per success</b></td><td className="r num"><b>{c(r.perSuccess.expected)}</b></td><td className="r num"><b>{c(r.perSuccess.worst)}</b></td></tr>
              <tr><td></td><td className="nm" colSpan={4}>Margin on {worstName}</td>
                <td className="r"><span className={"st " + tone(mExp)}>{mExp == null ? "—" : pct(mExp)}</span></td><td className="r"><span className={"st " + tone(mWorst)}>{mWorst == null ? "—" : pct(mWorst)}</span></td></tr>
            </tbody></table></div>
          </section>);
      }) : <EmptyState title="No waterfalls yet" line="They appear once the provider price tables are loaded." />}

      <h2 className="h2">Each partner&rsquo;s prices</h2>
      {pc.providers.length ? pc.providers.map((p) => (
        <section className="panel" key={p.name}><div className="panel-h"><h3 className="h2">{p.name}</h3><span className="small muted">Checked {p.items[0]?.checked}</span></div>
          <div className="tbl-wrap" style={{ border: 0 }} role="region" aria-label={`${p.name} prices`} tabIndex={0}><table className="tbl"><thead><tr>
            <th>Item</th><th>Unit</th><th className="r">Typical</th><th className="r">Worst</th><th>Charged on a miss</th><th>Source</th></tr></thead><tbody>
            {p.items.map((i) => <tr key={i.item}><td className="nm">{i.label}</td><td>{i.unit}</td><td className="r num">{c(i.expected)}</td><td className="r num">{c(i.worst)}</td>
              <td>{i.chargedOnMiss ? <span className="st warn">Yes</span> : "No"}</td><td className="small muted">{i.source}</td></tr>)}
          </tbody></table></div>
        </section>)) : <EmptyState title="No partner prices yet" line="Partner price tables are loaded with the pricing review migration." />}
    </>
  );
}
