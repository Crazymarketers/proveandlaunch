/**
 * Page `/sales/conversations`. Permission checked on the server: `sales.workspace` (via salesPage). A salesperson sees
 * their own calls (row-level security); the owner sees the team's and can switch to their own.
 */

import type { Metadata } from "next";
import { PartLink as Link } from "@/components/parts/PartLink";
import * as S from "@/products/launch/sales";
import * as AI from "@/platform/ai";
import { data, salesPage, seesTeam } from "../page-guard";

export const metadata: Metadata = { title: "Conversations" };

const REC: Record<S.CallRowView["recording"], [string, string]> = {
  available: ["Recording available", "tag ink"], processing: ["Processing", "tag"], failed: ["Processing failed", "tag alert"], none: ["No recording", "tag ghost"],
  not_recorded: ["Not recorded", "tag ghost"], deleted: ["Deleted", "tag ghost"],
};
const SUM: Record<string, [string, string]> = { draft: ["Needs approval", "tag lime"], approved: ["Approved", "tag ok"], rejected: ["Dismissed", "tag ghost"] };
const when = (d: Date) => new Intl.DateTimeFormat("en-US", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(d);

/** Design: Conversations (3.10). Call history, calls whose AI summary waits for review, and a link to the phone settings. */
export default async function Conversations({ searchParams }: { searchParams: Promise<{ tab?: string; who?: string; rep?: string }> }) {
  const actor = (await salesPage())!;
  const sp = await searchParams;
  const owner = actor.role === "owner";
  const team = seesTeam(actor);
  const mine = !team || sp.who === "mine";
  const tab = sp.tab === "review" ? "review" : "history";
  // ?rep= narrows the team's calls to one person (linked from the owner's Team → person page).
  const rep = team && !mine && sp.rep && /^[0-9a-f-]{36}$/i.test(sp.rep) ? sp.rep : null;
  const [res, phone] = await Promise.all([S.conversations(actor, { mine, rep }), S.phoneSystem(actor).catch(() => null)]);
  const calls = data(res);
  const sums = data(await AI.callSummariesFor(actor, calls.map((c) => c.id)));
  const byCall = new Map(sums.map((s) => [s.callId, s]));
  const review = calls.filter((c) => byCall.get(c.id)?.status === "draft");
  const rows = tab === "review" ? review : calls;
  const ph = phone?.ok ? phone.data : null;
  const q = (o: Record<string, string>) => `/sales/conversations?${new URLSearchParams({ tab, ...(team && mine ? { who: "mine" } : {}), ...(rep ? { rep } : {}), ...o })}`;
  const repName = rep ? calls[0]?.rep ?? null : null;
  return (
    <div className="stack s20">
      <div className="ph">
        <div className="ph-l"><span className="eyebrow">Conversations · Phone system</span><h1 className="h1">Call history</h1></div>
        <div className="ph-r">
          <span className="small">Phone system · <b>{ph?.ready ? "Connected" : "Not set up"}</b></span>{ph?.demo && <span className="tag">Demo</span>}
          {rows[0] && <Link className="btn" href={`/sales/conversations/${rows[0].id}`}>Call detail →</Link>}
        </div>
      </div>
      <div className="tabs" role="tablist">
        <Link role="tab" aria-selected={tab === "history"} className={"tab" + (tab === "history" ? " on" : "")} href={q({ tab: "history" })}>Call history <span className="num">{calls.length}</span></Link>
        <Link role="tab" aria-selected={tab === "review"} className={"tab" + (tab === "review" ? " on" : "")} href={q({ tab: "review" })}>Review <span className="num">{review.length}</span></Link>
        <Link role="tab" aria-selected={false} className="tab" href={owner ? "/app/settings?tab=phone" : "/sales/settings"}>Phone system settings</Link>
      </div>
      <div className="row between">
        {team ? <div className="seg"><Link className={!mine ? "on" : ""} aria-current={!mine ? "page" : undefined} href={`/sales/conversations?tab=${tab}`}>All team calls</Link><Link className={mine ? "on" : ""} aria-current={mine ? "page" : undefined} href={`/sales/conversations?tab=${tab}&who=mine`}>My calls</Link></div> : <span className="small"><b>My calls</b></span>}
        {rep ? <span className="small">Calls by <b>{repName ?? "this person"}</b> · <Link href={`/sales/conversations?tab=${tab}`}>Show all team calls</Link></span>
          : <span className="small muted">{team ? "You see the whole team’s calls." : "You see your own calls."}</span>}
      </div>
      {rows.length ? (
        <div className="tbl-wrap" role="region" aria-label="Conversations" tabIndex={0}>
          <table className="tbl">
            <thead><tr><th>Prospect</th><th>Rep</th><th>Duration</th><th>Outcome</th><th>Recording</th><th>Transcript</th><th>AI summary</th><th>When</th><th><span className="sr-only">Open</span></th></tr></thead>
            <tbody>
              {rows.map((c) => {
                const s = byCall.get(c.id);
                const sum = s ? SUM[s.status] ?? ["Writing…", "tag"] : c.transcript ? ["Not written", "tag ghost"] : ["Manual notes", "tag ghost"];
                return (
                  <tr key={c.id}>
                    <td><b>{c.name}</b>{c.company && <><br /><span className="small muted">{c.company}</span></>}</td>
                    <td>{c.rep}</td><td className="num">{c.length}</td><td>{c.outcome}</td>
                    <td><span className={REC[c.recording][1]}>{REC[c.recording][0]}</span></td>
                    <td>{c.transcript ? <span className="tag ok">Transcription completed</span> : <span className="tag ghost">—</span>}</td>
                    <td><span className={sum[1]}>{sum[0]}</span></td>
                    <td className="small">{when(c.startedAt)}</td>
                    <td><Link className="btn sm" href={`/sales/conversations/${c.id}`} aria-label={`Review the call with ${c.name}`}>Review</Link></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        ) : (
          <div className="panel"><div className="empty"><b>{tab === "review" ? "Nothing to review" : "No calls yet"}</b><span className="small">{tab === "review" ? "AI call summaries that need your approval show here." : "Calls from the Sales Floor and lead pages show here."}</span>
            {tab !== "review" && <Link className="btn lime sm" href="/sales/floor">Open the Sales Floor</Link>}</div></div>
        )}
      <p className="tiny muted">Calls are logged even when there’s no recording. Recording is never required to use Prove and Launch{ph?.recordCalls ? ", and recorded calls always play the consent message first." : "."}</p>
    </div>
  );
}
