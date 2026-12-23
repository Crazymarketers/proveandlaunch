/**
 * The owner overview's Learning card: experiments run, revenue influenced and the accuracy trend.
 */

import { PartLink as Link } from "@/components/parts/PartLink";
import type { OwnerCard } from "@/products/prove/learning/view";
import { money, num } from "@/shared/format";
import { LearningLabel } from "./LearningLabel";

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const month = (ym: string) => MON[Number(ym.slice(5, 7)) - 1] ?? ym;
const pct = (r: number | null) => (r === null ? "—" : `${Math.round(r * 100)}%`);

/** Owner overview: one summary card for the learning loop. Data from ownerCard() (research.owner_summary, owner only). */
export function OwnerLearningCard({ c }: { c: OwnerCard }) {
  const latest = [...c.trend].reverse().find((t) => t.rate !== null)?.rate ?? null;
  const dir = c.direction === "up" ? "Getting more accurate" : c.direction === "down" ? "Getting less accurate" : c.direction === "flat" ? "Holding steady" : "Not enough results yet";
  return (
    <section className="panel" aria-labelledby="own-learn-h">
      <div className="panel-h"><h2 className="h2" id="own-learn-h">Research and learning</h2><Link className="btn ghost sm" href="/marketing/learning">Open learning</Link></div>
      <div className="kpis k3" style={{ border: 0, borderBottom: "1px solid var(--line)", borderRadius: 0 }}>
        <div className="kpi"><span className="eyebrow">Experiments run</span><b>{num(c.experimentsRun)}</b><span className="delta">tests finished</span></div>
        <div className="kpi"><span className="eyebrow">Revenue influenced</span><b>{money(c.revenueInfluencedCents / 100)}</b><span className="delta">won on leads from research</span></div>
        <div className="kpi"><span className="eyebrow">Prediction accuracy</span><b>{pct(latest)}</b><span className={"delta" + (c.direction === "up" ? " up" : c.direction === "down" ? " down" : "")}>{dir}</span></div>
      </div>
      <div className="pad stack">
        {c.trend.length > 0 ? (
          <div className="stack" style={{ gap: 8 }} aria-label="Prediction accuracy by month">
            {c.trend.slice(-6).map((t) => (
              <div key={t.month} className="hbar"><span>{month(t.month)}</span><div className="bar lime" aria-hidden="true"><span style={{ width: t.rate === null ? "0%" : `${Math.round(t.rate * 100)}%` }} /></div><span className="num">{pct(t.rate)}</span></div>
            ))}
          </div>
        ) : <p className="small muted">Accuracy appears once real sales or ad results have been checked against a prediction.</p>}
        <LearningLabel />
      </div>
    </section>
  );
}
