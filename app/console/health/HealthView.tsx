"use client";
/**
 * Console system health view: the current incident, uptime, job queues, failed jobs, the problem list behind the
 * automatic fixer, alert channels and platform email.
 */

import Link from "next/link";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { useRun } from "@/components/console/useRun";
import { retryJobs, setProblemStatus, setQueuePaused } from "../actions";

/** What the health page passes in. */
export type HealthProps = {
  incident: { id: string; open: boolean; title: string; status: string; summary: string; affected: number } | null;
  kpis: (readonly [string, string, string])[];
  uptime: { name: string; days: string[]; pct: string; err: string }[];
  queues: { key: string; name: string; metric: string; detail: string; health: string; paused: boolean }[];
  jobs: { id: string; tenantId: string | null; business: string; provider: string; error: string; attempts: number; status: string }[];
  alertChannels: { slack: boolean; email: boolean };
  problems: { id: string; sort: "claude_fix" | "needs_you" | "watch"; status: string; area: string; message: string; count: number; regressions: number; lastSeen: string; fixPr: number | null; fromBrowser: boolean; fixNote: string | null }[];
  repoUrl: string;
  mail: {
    days: number; state: "on" | "off" | "no_sender";
    counts: { label: string; value: number; bad: boolean }[];
    problems: { at: string; what: string; event: string; domain: string; business: string; tenantId: string | null }[];
  };
};

/** Renders system health. */
export function HealthView({ incident, kpis, uptime, queues, jobs, alertChannels, problems, repoUrl, mail }: HealthProps) {
  const { run, fire } = useRun();
  const { ask, dialog } = useConfirm();
  const failed = jobs.filter((j) => j.status === "failed");
  const toggleQueue = (x: HealthProps["queues"][number]) => {
    if (x.paused) return fire(setQueuePaused({ key: x.key, paused: false }));
    ask({ title: `Pause ${x.name.toLowerCase()}?`, description: "It stops for every business. Waiting work is kept.", verb: "Pause queue", danger: true, needReason: true },
      (reason) => run(setQueuePaused({ key: x.key, paused: true, reason }), { undo: () => setQueuePaused({ key: x.key, paused: false }) }));
  };
  return (
    <>
      <div className="ph"><div className="ph-l"><span className="eyebrow">Live</span><h1 className="display d-m">System health</h1><p className="lede">Jobs, providers and errors across every business.</p>
        <span className="tiny muted">{channelLine(alertChannels)}</span></div></div>
      <section className="hero" style={{ gridTemplateColumns: "minmax(0, 1fr) auto" }}>
        <div className="stack s4"><span className="eyebrow">{incident?.open ? `Open incident · ${incident.status}` : "No open incident"}</span>
          <b className="h1">{incident?.open ? incident.title : "Everything is running"}</b>
          <span className="sub">{incident?.open ? (incident.summary || `${incident.affected} ${incident.affected === 1 ? "business" : "businesses"} affected.`) : incident ? "The last incident is resolved." : "No incidents recorded yet."}</span></div>
        {incident && <Link className="btn lime" href={`/console/health/${incident.id}`}>{incident.open ? "Open incident" : "View last incident"}</Link>}
      </section>
      <div className="kpis k4">{kpis.map(([l, v, d]) => <div className="kpi" key={l}><span className="eyebrow">{l}</span><b>{v}</b><span className="delta">{d}</span></div>)}</div>
      <section className="panel"><div className="panel-h"><h2 className="h2">Provider uptime, 30 days</h2>
        <span className="row"><span className="lg"><i></i>Up</span><span className="lg"><i style={{ background: "#E0A100" }}></i>Slow</span><span className="lg"><i style={{ background: "#B93A0B" }}></i>Down</span></span></div>
        <div className="list">
          {uptime.map((u) => (
            <div className="li" key={u.name}><span style={{ width: 120 }}><b>{u.name}</b></span>
              <span className="grow"><span className="up" role="img" aria-label={`${u.name}: up ${u.pct} of the last 30 days`}>{u.days.map((d, i) => <i key={i} className={d}></i>)}</span></span>
              <span className="num" style={{ width: 72, textAlign: "right" }}>{u.pct}</span><span className="num muted" style={{ width: 96, textAlign: "right" }}>{u.err}</span></div>))}
          {!uptime.length && <div className="li"><span className="grow small muted">No providers connected yet.</span></div>}
        </div></section>
      <h2 className="h2">Job queue</h2>
      <div className="g4">
        {queues.map((x) => (
          <section className="panel pad stack s8" key={x.key}>
            <div className="row between"><b>{x.name}</b><span className={"st " + (x.paused ? "off" : x.health)}>{x.paused ? "Paused" : x.health === "ok" ? "Normal" : "Slow"}</span></div>
            <b className="num" style={{ fontSize: 26 }}>{x.paused ? "Paused" : x.metric}</b><span className="small muted">{x.paused ? "Nothing is lost; work waits" : x.detail}</span>
            <button type="button" className="btn ghost sm" onClick={() => toggleQueue(x)} aria-label={`${x.paused ? "Resume" : "Pause"} queue: ${x.name}`}>{x.paused ? "Resume queue" : "Pause queue"}</button>
          </section>))}
      </div>
      <div className="row between"><h2 className="h2">Failed jobs</h2>{failed.length > 0 && <button type="button" className="btn lime" onClick={() => fire(retryJobs({}))}>Retry all jobs</button>}</div>
      {jobs.length ? (
        <div className="tbl-wrap" role="region" aria-label="Failed jobs" tabIndex={0}><table className="tbl"><thead><tr><th>Job</th><th>Business</th><th>Provider</th><th>Problem</th><th className="r">Tries</th><th>Status</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>
          {jobs.map((j) => (
            <tr key={j.id}><td className="num">{j.id}</td><td>{j.tenantId ? <Link href={`/console/businesses/${j.tenantId}`}>{j.business}</Link> : j.business}</td><td>{j.provider}</td><td>{j.error}</td>
              <td className="r num">{j.attempts}</td><td><span className={"st " + (j.status === "failed" ? "bad" : "warn")}>{j.status === "failed" ? "Failed" : "Retrying"}</span></td>
              <td className="acts">{j.status === "failed" && <button type="button" className="btn ghost sm" onClick={() => fire(retryJobs({ id: j.id }))} aria-label={`Retry ${j.id}`}>Retry job</button>}</td></tr>))}
        </tbody></table></div>
      ) : <section className="panel empty"><h2 className="h2">No failed jobs</h2><span className="small">Jobs that fail after three tries wait here so you can retry them.</span></section>}
      <Problems problems={problems} repoUrl={repoUrl} onIgnore={(p) => ask({ title: "Stop fixing this automatically?", description: "Claude will leave it alone until you hand it back. It still counts if it happens again.", verb: "Stop fixing", needReason: true },
        (reason) => run(setProblemStatus({ id: p.id, to: "ignored", reason }), { undo: () => setProblemStatus({ id: p.id, to: "open" }) }))}
        onReopen={(p) => fire(setProblemStatus({ id: p.id, to: "open" }))} />
      <PlatformEmail mail={mail} />
      {dialog}
    </>
  );
}

function channelLine(c: HealthProps["alertChannels"]): string {
  const on = [c.slack && "Slack", c.email && "email"].filter(Boolean).join(" and ");
  return on ? `New alerts and incidents are also sent to ${on}.` : "Alerts only show in the console. Add a Slack webhook or alert email to get them elsewhere.";
}

const SORT_LABEL = { needs_you: "Needs you", claude_fix: "Claude fixes", watch: "Just watching" } as const;
const STATUS_LABEL: Record<string, [string, string]> = {
  open: ["Waiting", "warn"], fixing: ["Being fixed", "warn"], pr_opened: ["Fix ready", "warn"], fix_merged: ["Fix live, watching", "ok"], fixed: ["Fixed", "ok"],
  not_a_bug: ["Not a bug", "off"], needs_person: ["Needs you", "bad"], ignored: ["Not auto-fixing", "off"],
};

/**
 * The problem list: errors caught while people use the app, one row per bug with how often it happened and how far the
 * automatic fix got. Needs-you problems come first. One action per row: stop automatic fixing, or hand it back.
 */
function Problems({ problems, repoUrl, onIgnore, onReopen }: { problems: HealthProps["problems"]; repoUrl: string; onIgnore: (p: HealthProps["problems"][number]) => void; onReopen: (p: HealthProps["problems"][number]) => void }) {
  const live = problems.filter((p) => p.status === "fix_merged").length;
  return (
    <>
      <div className="row between"><h2 className="h2">Problems</h2>{live > 0 && <span className="st ok">{live} {live === 1 ? "fix" : "fixes"} live, watching</span>}</div>
      <p className="small muted">Errors people hit while using the app. Claude fixes code problems on its own, tests them and puts them live; anything touching money, sign-in, keys or the database waits for you.</p>
      {problems.length ? (
        <div className="tbl-wrap" role="region" aria-label="Problems" tabIndex={0}><table className="tbl"><thead><tr><th>Problem</th><th>Where</th><th>Who fixes</th><th className="r">Times</th><th>Last seen</th><th>Status</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>
          {problems.map((p) => {
            const [label, tone] = STATUS_LABEL[p.status] ?? [p.status, "warn"];
            const closed = p.status === "ignored" || p.status === "not_a_bug";
            return (
              <tr key={p.id}><td>{p.message}{p.regressions > 0 && <span className="tiny muted"> · came back {p.regressions}×</span>}{p.fixNote && <><br /><span className="tiny muted">{p.fixNote}</span></>}</td>
                <td className="num">{p.area}{p.fromBrowser && <span className="tiny muted"> · browser</span>}</td><td>{SORT_LABEL[p.sort]}</td>
                <td className="r num">{p.count}</td><td className="num">{p.lastSeen}</td>
                <td><span className={"st " + tone}>{label}</span>{p.fixPr && <> <a href={`${repoUrl}/pull/${p.fixPr}`} target="_blank" rel="noreferrer" aria-label={`Fix pull request ${p.fixPr} (opens GitHub)`}>#{p.fixPr}</a></>}</td>
                <td className="acts">{closed
                  ? <button type="button" className="btn ghost sm" onClick={() => onReopen(p)} aria-label={`Hand back to Claude: ${p.message}`}>Hand back</button>
                  : p.status === "open" && p.sort !== "needs_you" && <button type="button" className="btn ghost sm" onClick={() => onIgnore(p)} aria-label={`Stop fixing automatically: ${p.message}`}>Stop fixing</button>}</td></tr>);
          })}
        </tbody></table></div>
      ) : <section className="panel empty"><h2 className="h2">No problems caught</h2><span className="small">Errors people hit while using the app show here, and Claude starts fixing code problems on its own.</span></section>}
    </>
  );
}

const EVENT_LABEL: Record<string, string> = { bounced: "Bounced", complained: "Marked as spam", suppressed: "Blocked", failed: "Failed" };

/** Platform email (account, security and billing messages): what was sent and what came back, last days. No addresses. */
function PlatformEmail({ mail }: { mail: HealthProps["mail"] }) {
  const state = mail.state === "on" ? null : mail.state === "no_sender" ? "Switched on, but no sender address is set. Nothing can be sent until MAIL_FROM is set."
    : "Switched off. Invites, codes, resets and receipts can't be emailed in production until platform email is switched on.";
  const total = mail.counts.reduce((a, c) => a + c.value, 0);
  return (
    <>
      <div className="row between"><h2 className="h2">Platform email, {mail.days} days</h2><span className={"st " + (mail.state === "on" ? "ok" : "warn")}>{mail.state === "on" ? "On" : "Not sending"}</span></div>
      {state && <p className="small muted">{state}</p>}
      {total > 0 ? (
        <div className="kpis k4">{mail.counts.map((c) => <div className="kpi" key={c.label}><span className="eyebrow">{c.label}</span><b style={c.bad && c.value ? { color: "var(--alert)" } : undefined}>{c.value}</b></div>)}</div>
      ) : <section className="panel empty"><h2 className="h2">No platform email yet</h2><span className="small">Invites, sign-up codes, password resets and receipts show here once they’re sent.</span></section>}
      {mail.problems.length > 0 && (
        <div className="tbl-wrap" role="region" aria-label="Platform email problems" tabIndex={0}><table className="tbl"><thead><tr><th>When</th><th>Email</th><th>What happened</th><th>Domain</th><th>Business</th></tr></thead><tbody>
          {mail.problems.map((p, i) => (
            <tr key={i}><td className="num">{p.at}</td><td>{p.what}</td><td><span className="st bad">{EVENT_LABEL[p.event] ?? p.event}</span></td><td>{p.domain}</td>
              <td>{p.tenantId ? <Link href={`/console/businesses/${p.tenantId}`}>{p.business}</Link> : p.business}</td></tr>))}
        </tbody></table></div>)}
    </>
  );
}
