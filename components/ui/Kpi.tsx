/**
 * KPI tiles and the row that lays them out.
 */

import type { ReactNode } from "react";
/** Design `.kpis` row. `cols` maps to the console's k3/k4/k5 grids. */
export function KpiRow({ cols, children }: { cols?: 3 | 4 | 5; children: ReactNode }) {
  return <div className={["kpis", cols && `k${cols}`].filter(Boolean).join(" ")}>{children}</div>;
}
/** One KPI tile: label, value and optional change. */
export function Kpi({ label, value, delta }: { label: string; value: ReactNode; delta?: ReactNode }) {
  return (
    <div className="kpi">
      <span className="eyebrow">{label}</span>
      <b>{value}</b>
      {delta != null && <span className="delta">{delta}</span>}
    </div>
  );
}
