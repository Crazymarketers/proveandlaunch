/**
 * Page `/sales/sequences`. Permission checked on the server: `sales.workspace` (via salesPage). Everyone in sales sees
 * the library; only the owner changes sequences (checked again by each action). A salesperson's numbers and
 * enrolments cover only their own leads.
 */

import type { Metadata } from "next";
import Link from "next/link";
import * as S from "@/products/launch/sales";
import * as AP from "@/platform/ai/autopilot";
import { shell } from "@/platform/business/overview";
import { withTenant } from "@/shared/db/tenant";
import { data, salesPage } from "../page-guard";
import { SequenceActions } from "./SequenceActions";

export const metadata: Metadata = { title: "Sequences" };
const TABS = ["library", "builder", "enrollments", "after-call", "ab"] as const;
type Tab = (typeof TABS)[number];
const pctTxt = (n: number | null) => (n === null ? "—" : `${n}%`);
const day = (iso: string) => new Intl.DateTimeFormat("en-US", { day: "numeric", month: "short" }).format(new Date(iso));
const ST_CLS: Record<string, string> = { active: "tag lime", paused: "tag", replied: "tag ok", finished: "tag ghost", removed: "tag ghost", bounced: "tag alert", unsubscribed: "tag alert" };

/** Design: Follow-up sequences (3.14). The library with each sequence's numbers, the builder, enrolments, after-call presets and A/B tests. */
export default async function Sequences({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const actor = (await salesPage())!;
  const sp = await searchParams;
  const tab: Tab = (TABS as readonly string[]).includes(sp.tab ?? "") ? (sp.tab as Tab) : "library";
  const [res, ap, running, sh] = await Promise.all([S.sequenceLibrary(actor), AP.settings(actor), AP.runsRunning(actor),
    withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as "sales" }, (q) => shell(q, actor.tenantId!, actor.userId))]);
  const lib = data(res);
  const s = data(ap);
  const owner = actor.role === "owner";
  const demo = lib.status.mode === "demo";
  const tabs: [Tab, string, number | null][] = [["library", "Library", lib.rows.length], ["builder", "Builder", null], ["enrollments", "Enrollments", lib.enrolments.length], ["after-call", "After-call rules", null], ["ab", "A/B tests", null]];
  const first = lib.rows[0];
  return (
    <div className="stack s20">
      <div className="row" style={{ justifyContent: "flex-end" }}>{first && <Link className="btn" href={`/sales/sequences/${encodeURIComponent(first.id)}`}>Sequence editor →</Link>}</div>
      <div className="ph">
        <div className="ph-l"><span className="eyebrow">Sequences · follow-up that never forgets</span><h1 className="h1">Sequence library</h1></div>
        <div className="ph-r">
          <SequenceActions canCreate={lib.canEdit} afu={{ presets: s.presets, maxTouches: s.maxTouches, canManage: s.canManage, running: data(running) }} me={sh.me} readOnly={sh.readOnly} />
        </div>
      </div>
      <p className="small muted" style={{ margin: 0 }}>Sends from your email sequencer · stops on reply, meeting or opt-out{demo ? " · Demo sequencer: nothing is ever sent." : ""}</p>
      <div className="tabs" role="tablist">
        {tabs.map(([k, l, n]) => <Link key={k} role="tab" aria-selected={tab === k} className={"tab" + (tab === k ? " on" : "")} href={`/sales/sequences?tab=${k}`}>{l}{n !== null && <> <span className="num">{n}</span></>}</Link>)}
      </div>

      {lib.status.mode === "none" ? (
        <div className="panel"><div className="empty"><b>{lib.status.needsReconnect ? "Your email sequencer needs reconnecting" : "Email sequences aren’t connected yet"}</b>
          <span className="small">{owner ? "Connect your sequencer in Company settings and your sequences show here." : "Ask your owner to connect the email sequencer in Company settings."}</span>
          {owner && <Link className="btn lime sm" href="/app/settings?tab=connections">Open Company settings</Link>}</div></div>
      ) : lib.unreachable ? (
        <div className="panel"><div className="empty"><b>The email sequencer didn’t answer</b><span className="small">Nothing changed. Try again in a minute.</span><Link className="btn sm" href="/sales/sequences">Try again</Link></div></div>
      ) : tab === "library" || tab === "builder" ? (
        lib.rows.length ? (
          <>
            {tab === "builder" && <div className="notice lime"><span>{lib.editing === "none" ? "Your sequencer’s steps are edited in its own app. The numbers here still update." : lib.canEdit ? "Pick a sequence to edit its steps, or start a new one." : "Only the owner changes sequences. You can open any of them to see the steps."}</span></div>}
            <div className="tbl-wrap" role="region" aria-label="Sequences" tabIndex={0}>
              <table className="tbl">
                <thead><tr><th>Sequence</th><th>Channels</th><th className="num">Steps</th><th className="num">Active</th><th className="num">Reply rate</th><th className="num">Meeting rate</th><th className="num">Opt-out</th><th>Status</th><th><span className="sr-only">Edit</span></th></tr></thead>
                <tbody>
                  {lib.rows.map((r) => (
                    <tr key={r.id}>
                      <td><b>{r.name}</b><br /><span className="small muted">{demo ? "Demo sequence" : "In your sequencer"}</span></td>
                      <td className="small">{r.channels ?? "—"}</td>
                      <td className="num">{r.steps ?? "—"}</td><td className="num">{r.sending}</td>
                      <td className="num">{pctTxt(r.replyRate)}</td><td className="num">{pctTxt(r.meetingRate)}</td><td className="num">{pctTxt(r.optOutRate)}</td>
                      <td><span className={r.active ? "tag lime" : "tag ghost"}>{r.active ? "Active" : "Paused"}</span></td>
                      <td><Link className="btn ghost sm" href={`/sales/sequences/${encodeURIComponent(r.id)}`} aria-label={`${lib.canEdit ? "Edit" : "Open"} ${r.name}`}>{lib.canEdit ? "Edit" : "Open"}</Link></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="tiny muted">{lib.mine ? "Numbers cover your own leads. " : ""}Rates are out of everyone ever put in the sequence. Meeting rate counts a meeting booked after they were added.</p>
          </>
        ) : (
          <div className="panel"><div className="empty"><b>No sequences yet</b><span className="small">{lib.canEdit ? "Start one with “New sequence”." : owner ? "Create sequences in your sequencer’s own app and they show here." : "Your owner hasn’t made any sequences yet."}</span></div></div>
        )
      ) : tab === "enrollments" ? (
        lib.enrolments.length ? (
          <div className="tbl-wrap" role="region" aria-label="People in a sequence" tabIndex={0}>
            <table className="tbl">
              <thead><tr><th>Lead</th><th>Sequence</th><th>Started</th><th>Last activity</th><th>Status</th><th><span className="sr-only">Open lead</span></th></tr></thead>
              <tbody>
                {lib.enrolments.map((e) => (
                  <tr key={`${e.leadId}:${e.sequenceId}`}>
                    <td><b>{e.lead}</b><br /><span className="small muted">{e.company}</span></td>
                    <td className="small">{e.sequence}</td><td className="small">{day(e.startedAt)}</td><td className="small">{e.lastEventAt ? day(e.lastEventAt) : "—"}</td>
                    <td><span className={ST_CLS[e.status] ?? "tag"}>{e.label}</span></td>
                    <td><Link className="btn sm" href={`/sales/leads/${e.leadId}#sequence`} aria-label={`Open ${e.lead}`}>Open lead</Link></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="panel"><div className="empty"><b>Nobody is in a sequence yet</b><span className="small">Put a lead in a sequence from its lead page, or add a whole prospect list.</span><Link className="btn lime sm" href="/sales/pipeline">Enroll leads from pipeline</Link></div></div>
        )
      ) : tab === "after-call" ? (
        <div className="stack s12">
          <p className="small muted" style={{ margin: 0 }}>After a call, Autopilot starts a follow-up from one of these presets and drafts each message. A person approves every email and text before it sends.</p>
          <div className="tbl-wrap" role="region" aria-label="Follow-up presets" tabIndex={0}>
            <table className="tbl">
              <thead><tr><th>Preset</th><th className="num">Follow-ups</th><th className="num">Days between</th><th>Channels</th><th>Tone</th><th>Steps</th></tr></thead>
              <tbody>
                {s.presets.map((p) => (
                  <tr key={p.key}><td><b>{p.label}</b>{p.team && <><br /><span className="small muted">Team preset</span></>}</td><td className="num">{p.touches}</td><td className="num">{p.gap}</td><td className="small">{p.channel}</td><td className="small">{p.tone}</td><td className="small">{p.steps.join(" → ")}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <div className="panel"><div className="empty"><b>A/B tests run in your email sequencer</b><span className="small">Split-test subject lines and openers there. Results aren’t shown here yet.</span><Link className="btn sm" href="/sales/sequences">Back to the library</Link></div></div>
      )}
    </div>
  );
}
