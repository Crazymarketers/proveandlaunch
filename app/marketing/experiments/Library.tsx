/**
 * The experiment library table (client), with compare.
 */
"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import type { LibraryRow } from "@/products/prove/research";
import { when } from "@/shared/format";
import { statusTag } from "./status";

/** The library table with compare: tick two or three finished experiments, then Compare. */
export function Library({ rows }: { rows: LibraryRow[] }) {
  const router = useRouter();
  const [pick, setPick] = useState<string[]>([]);
  const toggle = (id: string) => setPick(pick.includes(id) ? pick.filter((x) => x !== id) : pick.length < 3 ? [...pick, id] : pick);
  return (
    <>
      <div className="panel"><div className="tbl-wrap" role="region" aria-label="Experiments" tabIndex={0}><table className="tbl"><thead><tr>
        <th><span className="sr-only">Compare</span></th><th>Experiment</th><th>Model</th><th>Result</th><th>Status</th><th><span className="sr-only">Actions</span></th>
      </tr></thead><tbody>
        {rows.map((e) => {
          const done = e.status === "complete";
          return (
            <tr key={e.id}>
              <td><input type="checkbox" checked={pick.includes(e.id)} disabled={!done || (!pick.includes(e.id) && pick.length >= 3)} onChange={() => toggle(e.id)}
                aria-label={done ? `Compare “${e.briefPreview.slice(0, 40)}”` : "Only finished experiments can be compared"} style={{ width: 20, height: 20 }} /></td>
              <td><b>{e.briefPreview.slice(0, 80)}</b><small style={{ display: "block" }} className="muted">{when(e.createdAt)}</small></td>
              <td>{e.modelName}</td>
              <td className="small">{e.verdict ?? "—"}</td>
              <td>{statusTag(e.status, e.statusLabel)}</td>
              <td style={{ textAlign: "right" }}><Link className={done ? "btn sm lime" : "btn sm"} href={done ? `/marketing/experiments/${e.id}/results` : `/marketing/experiments/${e.id}`}>
                {done ? "See results →" : e.status === "draft" ? "Continue" : "Open"}</Link></td>
            </tr>);
        })}
      </tbody></table></div></div>
      <div className="row" role="status">
        <span className="small muted">{pick.length ? `${pick.length} selected. ${pick.length < 2 ? "Pick one more to compare." : ""}` : "Tick two or three finished experiments to compare them."}</span>
        <span className="sp" />
        {pick.length > 0 && <button type="button" className="btn ghost" onClick={() => setPick([])}>Clear selection</button>}
        <button type="button" className="btn lime" disabled={pick.length < 2} onClick={() => router.push(`/marketing/experiments/compare?ids=${pick.join(",")}`)}>Compare {pick.length >= 2 ? pick.length : ""}</button>
      </div>
    </>
  );
}
