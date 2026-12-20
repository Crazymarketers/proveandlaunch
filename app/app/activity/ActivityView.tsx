"use client";
/**
 * Owner activity page view (client): the business's own activity feed with search, one person at a time if the owner
 * wants, and a CSV download for their own reports. Data comes from the server page; choosing a person reloads it from
 * the server (?who=), and the download is built and audited on the server.
 */

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useRun } from "@/components/console/useRun";
import { useToast } from "@/components/ui/Toast";
import * as A from "../actions";

type Row = { id: string; t: number; when: string; who: string; action: string; detail: string };
const PERIODS = ["All time", "Today", "Last 7 days", "Last 30 days"] as const;
type P = (typeof PERIODS)[number];
const DAYS: Record<P, 1 | 7 | 30 | null> = { "All time": null, Today: 1, "Last 7 days": 7, "Last 30 days": 30 };
const since = (p: P) => { if (p === "All time") return 0; const d = new Date(); d.setHours(0, 0, 0, 0); return p === "Today" ? d.getTime() : d.getTime() - (DAYS[p]! - 1) * 86_400_000; };

/** Saves the server's CSV as a file. */
function download(csv: string, name: string, toast: (m: string) => void) {
  try {
    const u = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    const a = document.createElement("a"); a.href = u; a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(u), 2000);
  } catch { toast("Your browser blocked the download. Allow downloads for this site and try again."); }
}

/** Renders the activity feed rows. `person` is the one person the server narrowed to, if any. */
export function ActivityView({ rows, people, person }: { rows: Row[]; people: { id: string; name: string }[]; person: string | null }) {
  const router = useRouter();
  const { run, pending } = useRun();
  const toast = useToast();
  const [q, setQ] = useState("");
  const [p, setP] = useState<P>("All time");
  const lo = since(p);
  const list = rows.filter((r) => r.t >= lo && `${r.when} ${r.who} ${r.action} ${r.detail}`.toLowerCase().includes(q.trim().toLowerCase()));
  const pick = (id: string) => router.push(id ? `/app/activity?who=${encodeURIComponent(id)}` : "/app/activity");
  const exportCsv = () => run(A.exportActivity({ who: person, days: DAYS[p] }), { onOk: (r) => download(String(r.data?.csv ?? ""), String(r.data?.filename ?? "activity.csv"), toast) });
  return (
    <>
      <div className="ph"><div className="ph-l"><span className="eyebrow">Record</span><h1 className="display d-m">Activity</h1><p className="lede">Who did what in your business.</p></div>
        {(rows.length > 0 || person) && <div className="ph-r"><button type="button" className="btn lime" disabled={pending || !rows.length} aria-busy={pending} onClick={exportCsv}>Download CSV</button></div>}</div>
      {(rows.length > 0 || person) && (
        <div className="row">
          <input className="input" style={{ width: 260, maxWidth: "100%" }} aria-label="Search activity" placeholder="Search activity…" autoComplete="off" value={q} onChange={(e) => setQ(e.target.value)} />
          <select className="select" style={{ width: 200, maxWidth: "100%" }} aria-label="Person" value={person ?? ""} onChange={(e) => pick(e.target.value)}><option value="">Everyone</option>{people.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select>
          <select className="select" style={{ width: 160, maxWidth: "100%" }} aria-label="Period" value={p} onChange={(e) => setP(e.target.value as P)}>{PERIODS.map((o) => <option key={o}>{o}</option>)}</select>
        </div>
      )}
      <section className="panel">
        <div className="list">
          {list.map((a) => <div key={a.id} className="li"><span className="num muted" style={{ width: 110 }}>{a.when}</span><span className="grow"><b>{a.action}</b><small>{a.detail}</small></span><span>{a.who}</span></div>)}
          {!list.length && (rows.length || person
            ? <div className="empty"><h2 className="h2">Nothing matches</h2><span className="small">Try broader words or a longer period.</span><button type="button" className="btn ghost sm" onClick={() => { setQ(""); setP("All time"); if (person) pick(""); }}>Clear all filters</button></div>
            : <div className="empty"><h2 className="h2">Nothing yet</h2><span className="small">Invites, sign-ins and changes your team makes appear here.</span><Link className="btn ghost sm" href="/app/team">Open team</Link></div>)}
        </div>
      </section>
    </>
  );
}
