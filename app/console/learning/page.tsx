/**
 * Page `/console/learning`. Permission checked on the server: `platform.console`.
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { consoleAccuracy } from "@/products/prove/learning/view";
import { EmptyState } from "@/components/ui/States";

export const metadata: Metadata = { title: "Engine accuracy" };

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const month = (ym: string) => `${MON[Number(ym.slice(5, 7)) - 1] ?? ""} ${ym.slice(2, 4)}`;
const pct = (r: number | null) => (r === null ? "Hidden" : `${Math.round(r * 100)}%`);

/**
 * Super admin: how often each engine's predictions matched real results, per pinned version, across all businesses.
 * Anonymised: no business is named, no phrase or experiment content is shown, and any cell with fewer than 3 businesses
 * is hidden. Spot a version that is getting worse, then roll it back on the engines page.
 */
export default async function EngineAccuracy() {
  const actor = await requireActor("platform.research");
  const rows = await consoleAccuracy(actor);
  const worse = rows.filter((r) => r.worsening);
  return (
    <>
      <div className="ph">
        <div className="ph-l">
          <span className="eyebrow">Research · all businesses</span>
          <h1 className="display d-m">Engine accuracy</h1>
          <p className="lede">How often each engine’s predictions matched real sales and ad results. Scores only, anonymised.</p>
        </div>
      </div>
      {worse.length > 0 && (
        <div className="notice alert" role="status"><span className="grow"><b>{worse.length === 1 ? "One engine version is" : `${worse.length} engine versions are`} getting worse:</b> {worse.map((w) => `${w.engine} ${w.version.slice(0, 7)} (${w.modelName})`).join(", ")}. Accuracy fell 15 points or more last month.</span></div>
      )}
      {!rows.length ? (
        <EmptyState title="No predictions checked yet" line="Accuracy appears once businesses’ real sales or ad results have been compared with what an engine predicted." />
      ) : (
        <section className="panel" aria-labelledby="acc-h">
          <div className="panel-h"><h2 className="h2" id="acc-h">Accuracy per engine and pinned version</h2><span className="small muted">Cells with fewer than 3 businesses are hidden</span></div>
          <div className="tbl-wrap"><table className="tbl">
            <caption className="sr-only">Match rate per engine, version and research model, with the last months</caption>
            <thead><tr><th scope="col">Engine</th><th scope="col">Version</th><th scope="col">Model</th><th scope="col" className="r">Businesses</th><th scope="col" className="r">Predictions</th><th scope="col" className="r">Matched</th><th scope="col">By month</th><th scope="col">Trend</th></tr></thead>
            <tbody>{rows.map((r) => (
              <tr key={`${r.engine}|${r.version}|${r.modelType}`}>
                <td className="nm">{r.engine}</td><td className="num">{r.version.slice(0, 7)}</td><td>{r.modelName}</td>
                <td className="r num">{r.tenants < 3 ? "Fewer than 3" : r.tenants}</td><td className="r num">{r.matchRate === null ? "—" : r.predictions}</td>
                <td className="r num">{pct(r.matchRate)}</td>
                <td className="small">{r.byMonth.length ? r.byMonth.slice(-4).map((m) => `${month(m.month)}: ${pct(m.matchRate)}`).join(" · ") : <span className="muted">—</span>}</td>
                <td>{r.worsening ? <span className="tag alert">Getting worse</span> : r.matchRate === null ? <span className="tag ghost">Too few</span> : <span className="tag ok">Steady</span>}</td>
              </tr>
            ))}</tbody>
          </table></div>
        </section>
      )}
    </>
  );
}
