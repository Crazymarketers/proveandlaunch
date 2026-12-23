/**
 * Console research engines view (client): engines on/off and rollback, usage and margin per business, and plan
 * limits.
 */
"use client";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { useRun } from "@/components/console/useRun";
import { Kpi, KpiRow } from "@/components/ui/Kpi";
import { ago, num } from "@/shared/format";
import type { EngineRow, MediaOverview, PlanLimitRow, UsageRow } from "@/products/prove/research/console";
import { rollbackEngine, setEngineEnabled, setPlanLimits } from "./actions";

type Props = { engines: EngineRow[]; usage: UsageRow[]; media: MediaOverview; limits: PlanLimitRow[]; month: string; months: { value: string; label: string }[] };

const usd = (c: number) => (c < 0 ? "−$" : "$") + (Math.abs(c) / 100).toFixed(2);
const dur = (ms: number | null) => (ms == null ? "—" : ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`);
const pct = (x: number) => `${Math.round(x * 100)}%`;
const healthCls = (h: EngineRow["health"]["state"]) => (h === "ok" ? "st ok" : h === "down" ? "st bad" : "st off");
const healthLabel = (h: EngineRow["health"]["state"]) => (h === "ok" ? "Healthy" : h === "down" ? "Down" : "Not connected");
type LimitField = "maxExperimentsMonth" | "maxPersonas" | "maxRounds" | "maxAdsPerTest";
const LIMIT_COLS: [LimitField, string][] = [["maxExperimentsMonth", "Experiments a month"], ["maxPersonas", "Personas per run"], ["maxRounds", "Rounds per run"], ["maxAdsPerTest", "Ads per Ad test"]];

/** Super admin research console. Design: none drawn; built from the console's existing page, KPI, table and dialog patterns. */
export function ResearchConsoleView({ engines, usage, media, limits, month, months }: Props) {
  const { run, fire } = useRun();
  const { ask, dialog } = useConfirm();
  const router = useRouter();
  const [edit, setEdit] = useState<Record<string, Partial<Record<LimitField, string>>>>({});
  const [limitErr, setLimitErr] = useState<Record<string, string>>({});

  const live = engines;
  const queue = engines.reduce((a, e) => a + e.queue, 0);
  const runs = engines.reduce((a, e) => a + e.runs30d, 0), failed = engines.reduce((a, e) => a + e.failed30d, 0);
  const totals = usage.reduce((t, u) => ({ cost: t.cost + u.costCents, rev: t.rev + u.revenueCents, n: t.n + u.experiments }), { cost: 0, rev: 0, n: 0 });

  const toggle = (e: EngineRow) => ask(e.enabled
    ? { title: `Turn off ${e.name}?`, description: `New runs of ${e.models.join(", ") || "its models"} are refused for every business until you turn it back on. Runs already going finish. Businesses see "paused for maintenance", never the engine name.`, verb: `Turn off ${e.name}`, danger: true, needReason: true }
    : { title: `Turn on ${e.name}?`, description: `Businesses can run ${e.models.join(", ") || "its models"} again.`, verb: `Turn on ${e.name}`, needReason: true },
  (reason) => run(setEngineEnabled({ key: e.key, enabled: !e.enabled, reason })));
  const rollback = (e: EngineRow) => ask({ title: `Roll ${e.name} back to ${e.previousVersion}?`, description: `${e.name} is pinned to ${e.pinnedVersion} now. Rolling back pins ${e.previousVersion} and redeploys the service at that version. A second rollback undoes this.`,
    verb: "Roll back", danger: true, needReason: true }, (reason) => run(rollbackEngine({ key: e.key, reason })));

  const val = (p: PlanLimitRow, f: LimitField) => edit[p.planKey]?.[f] ?? String(p[f]);
  const changed = (p: PlanLimitRow) => LIMIT_COLS.some(([f]) => edit[p.planKey]?.[f] != null && Number(edit[p.planKey]![f]) !== p[f]);
  const saveLimits = (p: PlanLimitRow) => fire(setPlanLimits({ planKey: p.planKey, ...Object.fromEntries(LIMIT_COLS.map(([f]) => [f, Number(val(p, f))])) as Record<LimitField, number> }), {
    onOk: () => { setEdit({ ...edit, [p.planKey]: {} }); setLimitErr({ ...limitErr, [p.planKey]: "" }); },
    onFail: (r) => setLimitErr({ ...limitErr, [p.planKey]: r.error }),
  });

  return (
    <>
      <div className="ph"><div className="ph-l"><span className="eyebrow">Research</span><h1 className="display d-m">Research engines</h1>
        <p className="lede">Engine health and versions, what research costs per business, and the limits each plan includes. Businesses never see engine names.</p></div></div>

      <KpiRow cols={4}>
        <Kpi label="Engines on" value={`${engines.filter((e) => e.enabled).length} of ${engines.length}`} />
        <Kpi label="Waiting to run" value={num(queue)} delta="across all engines" />
        <Kpi label="Failure rate" value={runs ? pct(failed / runs) : "—"} delta={runs ? `${num(failed)} of ${num(runs)} runs, 30 days` : "no runs in 30 days"} />
        <Kpi label="Research margin" value={usd(totals.rev - totals.cost)} delta={`${num(totals.n)} experiments this period`} />
      </KpiRow>

      <section className="panel" aria-labelledby="eng-h"><div className="panel-h"><h2 className="h2" id="eng-h">Engines</h2></div>
        {live.length ? (
          <div className="tbl-wrap" role="region" aria-label="Engines" tabIndex={0}><table className="tbl"><thead><tr>
            <th>Engine</th><th>Status</th><th>Health</th><th>Pinned version</th><th className="r">Queue</th><th className="r">Avg run</th><th className="r">Failure rate</th><th className="r">Cost per run</th><th><span className="sr-only">Actions</span></th>
          </tr></thead><tbody>
            {live.map((e) => (
              <tr key={e.key}>
                <td className="nm">{e.name}<small>{e.models.length ? `Runs ${e.models.join(", ")}` : "No models routed yet"}</small></td>
                <td><span className={e.enabled ? "st ok" : "st bad"}>{e.enabled ? "On" : "Off"}</span>{!e.enabled && e.disabledReason && <small className="muted" style={{ display: "block" }}>{e.disabledReason}</small>}</td>
                <td><span className={healthCls(e.health.state)} title={e.health.detail}>{healthLabel(e.health.state)}</span><small className="muted" style={{ display: "block" }}>{e.health.detail}</small></td>
                <td className="num" translate="no">{e.pinnedVersion ?? "—"}{e.previousVersion && <small className="muted" style={{ display: "block" }}>Previous {e.previousVersion}</small>}</td>
                <td className="r num">{num(e.queue)}{e.running ? <small className="muted" style={{ display: "block" }}>{e.running} running</small> : null}</td>
                <td className="r num">{dur(e.avgRunMs)}</td>
                <td className="r num">{e.runs30d ? pct(e.failureRate) : "—"}<small className="muted" style={{ display: "block" }}>{e.runs30d ? `${e.failed30d} of ${e.runs30d}` : "no runs"}</small></td>
                <td className="r num">{e.costPerRunCents == null ? "—" : usd(e.costPerRunCents)}</td>
                <td className="acts"><span className="row" style={{ gap: 6, justifyContent: "flex-end" }}>
                  {e.previousVersion && <button type="button" className="btn ghost sm" onClick={() => rollback(e)} aria-label={`Roll ${e.name} back to ${e.previousVersion}`}>Roll back</button>}
                  <button type="button" className={e.enabled ? "btn ghost sm" : "btn lime sm"} onClick={() => toggle(e)} aria-label={`${e.enabled ? "Turn off" : "Turn on"} ${e.name}`}>{e.enabled ? "Turn off" : "Turn on"}</button>
                </span></td>
              </tr>))}
          </tbody></table></div>
        ) : <div className="panel empty"><h2 className="h2">No engines yet</h2><span className="small">Engines appear here once they are registered by the database setup.</span></div>}
        <p className="small muted" style={{ padding: "0 16px 14px" }}>Figures cover finished runs in the last 30 days. Failed runs raise a Security alert (one per engine per hour) and go to Slack or email when those are set up. Last checked {engines[0] ? ago(engines[0].health.checkedAt) : "just now"}.</p>
      </section>

      <section className="panel" aria-labelledby="use-h">
        <div className="panel-h row between"><h2 className="h2" id="use-h">Usage by business</h2>
          <label className="row small">Month <select className="select" style={{ width: 180 }} value={month} onChange={(e) => router.push(`/console/research?month=${e.target.value}`)}>
            {months.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}</select></label></div>
        {usage.length ? (
          <div className="tbl-wrap" role="region" aria-label="Research usage by business" tabIndex={0}><table className="tbl"><thead><tr>
            <th>Business</th><th className="r">Experiments</th><th className="r">Tokens</th><th className="r">Engine cost</th><th className="r">Credits charged</th><th className="r">Margin</th>
          </tr></thead><tbody>
            {usage.map((u) => (
              <tr key={u.tenantId}><td className="nm">{u.name}{u.failed ? <small>{u.failed} failed</small> : null}</td><td className="r num">{num(u.experiments)}</td><td className="r num">{num(u.tokens)}</td>
                <td className="r num">{usd(u.costCents)}</td><td className="r num">{num(u.credits)}<small className="muted" style={{ display: "block" }}>{usd(u.revenueCents)}</small></td>
                <td className="r num"><span className={"st " + (u.marginCents > 0 ? "ok" : u.marginCents === 0 ? "off" : "bad")}>{usd(u.marginCents)}</span></td></tr>))}
          </tbody></table></div>
        ) : <div className="panel empty"><h2 className="h2">No research this month</h2><span className="small">Businesses that run experiments show here with their cost, credits and margin.</span></div>}
        <p className="small muted" style={{ padding: "0 16px 14px" }}>Margin is credits charged at the live credit price minus what the engines cost. Credits show once research charging is switched on.</p>
      </section>

      <section className="panel" aria-labelledby="see-h">
        <div className="panel-h row between"><h2 className="h2" id="see-h">Seeing and listening</h2>
          <span className={healthCls(media.health.state)} title={media.health.detail}>Media service: {healthLabel(media.health.state)}</span></div>
        <div className="pad stack s12">
          <p className="small muted" style={{ margin: 0 }}>Pictures, video and sound businesses upload: virus scan, key frames, speech written out inside the media service, and what is on screen read by the chat model on the Research AI model card, which must accept pictures. {media.health.detail}.</p>
          <KpiRow cols={4}>
            <Kpi label="Files looked at" value={num(media.ready)} delta={`${num(media.minutes)} minutes watched and heard`} />
            <Kpi label="Refused" value={num(media.refused)} delta={`${num(media.refusedBy.virus)} by the virus scan`} />
            <Kpi label="Waiting" value={num(media.waiting)} delta="being checked now" />
            <Kpi label="Storage held" value={`${(media.storageBytes / 1024 ** 3).toFixed(2)} GB`} delta={`${num(media.tokens)} AI tokens this month`} />
          </KpiRow>
        </div>
        {media.businesses.length ? (
          <div className="tbl-wrap" role="region" aria-label="Seeing and listening by business" tabIndex={0}><table className="tbl"><thead><tr>
            <th>Business</th><th className="r">Files</th><th className="r">Refused</th><th className="r">Minutes</th><th className="r">Smart briefs</th><th className="r">Tokens</th><th className="r">Storage</th>
          </tr></thead><tbody>
            {media.businesses.map((b) => (
              <tr key={b.tenantId}><td className="nm">{b.name}{b.waiting ? <small>{b.waiting} being checked</small> : null}</td><td className="r num">{num(b.ready)}</td><td className="r num">{num(b.refused)}</td>
                <td className="r num">{num(b.minutes)}</td><td className="r num">{num(b.briefs)}{b.voice ? <small className="muted" style={{ display: "block" }}>{b.voice} spoken answers</small> : null}</td>
                <td className="r num">{num(b.tokens)}</td><td className="r num">{(b.storageBytes / 1024 ** 2).toFixed(1)} MB</td></tr>))}
          </tbody></table></div>
        ) : <div className="panel empty"><h2 className="h2">No files this month</h2><span className="small">Businesses that upload pictures, video or sound, or use the smart brief, show here.</span></div>}
        <p className="small muted" style={{ padding: "0 16px 14px" }}>Counts only: files, transcripts and briefs stay with each business. File analysis and brief suggestions are not charged to businesses yet; their tokens show here so you can see the cost.</p>
      </section>

      <section className="panel" aria-labelledby="lim-h"><div className="panel-h"><h2 className="h2" id="lim-h">Plan limits</h2></div>
        {limits.length ? (
          <div className="tbl-wrap" role="region" aria-label="Research limits per plan" tabIndex={0}><table className="tbl"><thead><tr>
            <th>Plan</th>{LIMIT_COLS.map(([, l]) => <th key={l}>{l}</th>)}<th><span className="sr-only">Actions</span></th>
          </tr></thead><tbody>
            {limits.map((p) => (
              <tr key={p.planKey}>
                <td className="nm">{p.planName}<small>{p.isDefault ? "Using the defaults" : "Set by you"}</small>{limitErr[p.planKey] && <small role="alert" style={{ color: "#B93A0B", display: "block" }}>{limitErr[p.planKey]}</small>}</td>
                {LIMIT_COLS.map(([f, l]) => (
                  <td key={f}><input className="input num" style={{ width: 100 }} inputMode="numeric" autoComplete="off" aria-label={`${p.planName}: ${l}`} value={val(p, f)}
                    onChange={(ev) => setEdit({ ...edit, [p.planKey]: { ...edit[p.planKey], [f]: ev.target.value.replace(/[^0-9]/g, "") } })} /></td>))}
                <td className="acts"><button type="button" className="btn lime sm" disabled={!changed(p)} onClick={() => saveLimits(p)} aria-label={`Save limits for ${p.planName}`}>Save limits</button></td>
              </tr>))}
          </tbody></table></div>
        ) : <div className="panel empty"><h2 className="h2">No plans yet</h2><span className="small">Add plans in Plans &amp; pricing first.</span></div>}
        <p className="small muted" style={{ padding: "0 16px 14px" }}>Experiments a month is checked when a business saves an experiment. Personas, rounds and ads per test are checked when a run is set up.</p>
      </section>
      {dialog}
    </>
  );
}
