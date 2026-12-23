/**
 * Page `/marketing/ads`. Permission checked on the server: `marketing.workspace` (via marketingPage), then `ads.report`
 * to read; launching and stopping also need `ads.launch` (checked again in the ads module).
 */

import type { Metadata } from "next";
import { PartLink as Link } from "@/components/parts/PartLink";
import * as Ads from "@/products/launch/ads";
import { can } from "@/platform/identity/permissions";
import { num, when } from "@/shared/format";
import { EmptyState } from "@/components/ui/States";
import { data, marketingPage } from "../page-guard";
import { LaunchForm, ResultsForm, StopButton } from "./AdForms";

export const metadata: Metadata = { title: "Ads" };

const dollars = (c: number) => "$" + (c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pct = (r: number | null) => (r === null ? "—" : (r * 100).toFixed(r < 0.1 ? 2 : 1) + "%");

/**
 * Ads: the "run the ads" step of the loop. Approved ads from research wait here to be launched on the business's own ad
 * account; each launch gets a tracked link; real results (typed or pasted) flow to Learning, which compares them with what
 * the test predicted. Not on the design canvas; built from the existing marketing pieces (page head, KPI row, panels,
 * table, forms). One primary action per state: record a launch, then report results.
 */
export default async function AdsPage() {
  const actor = await marketingPage();
  if (!actor || !can(actor, "ads.report", { tenantId: actor.tenantId })) {
    return (
      <section className="panel empty" style={{ margin: "40px auto", maxWidth: 520 }}>
        <h1 className="h1">Ads are for marketing and the owner</h1>
        <span className="small">Your role doesn’t include this page. Ask the owner if you need something from it.</span>
        <Link className="btn lime" href="/">Back to your workspace</Link>
      </section>
    );
  }
  const canLaunch = can(actor, "ads.launch", { tenantId: actor.tenantId });
  const drafts = data(await Ads.drafts(actor));
  const live = data(await Ads.launches(actor));
  const launchedDrafts = new Set(live.map((l) => l.draftId));
  const ready = drafts.filter((d) => d.status === "approved" && !launchedDrafts.has(d.id));
  const waiting = drafts.filter((d) => d.status === "awaiting_approval");
  const totals = live.reduce((a, l) => ({ spend: a.spend + l.totals.spendCents, imp: a.imp + l.totals.impressions, clicks: a.clicks + l.totals.clicks, conv: a.conv + l.totals.conversions }),
    { spend: 0, imp: 0, clicks: 0, conv: 0 });

  return (
    <div className="stack s28">
      <div className="ph"><div className="ph-l"><span className="eyebrow">Marketing</span><h1 className="display d-m">Ads</h1>
        <p className="lede">Launch the ads your research picked, then report what really happened. Learning checks the results against the prediction.</p></div>
        <div className="ph-r"><Link className="btn" href="/marketing/learning">See prediction vs reality</Link></div></div>

      {live.length > 0 && (
        <div className="kpis k4" role="group" aria-label="All launched ads">
          <div className="kpi"><span className="eyebrow">Live now</span><b>{num(live.filter((l) => l.status === "live").length)}</b></div>
          <div className="kpi"><span className="eyebrow">Spend reported</span><b>{dollars(totals.spend)}</b></div>
          <div className="kpi"><span className="eyebrow">Click rate</span><b>{pct(totals.imp ? totals.clicks / totals.imp : null)}</b></div>
          <div className="kpi"><span className="eyebrow">Cost per conversion</span><b>{totals.conv ? dollars(Math.round(totals.spend / totals.conv)) : "—"}</b></div>
        </div>
      )}

      {!drafts.length && !live.length && (
        <EmptyState eyebrow="Ads" title="No ads yet" line="Run an Ad test, open its results and choose “Approve ad copy”. Once a marketing lead approves it, launch it from here and report how it did."
          action={<Link className="btn lime" href="/marketing/research/new?model=ad">Start an Ad test</Link>} />
      )}

      {ready.length > 0 && (
        <section className="panel" aria-labelledby="h-ready">
          <div className="panel-h"><h2 className="h2" id="h-ready">Approved and ready to launch</h2><span className="small muted">{num(ready.length)}</span></div>
          <div className="pad stack s16">
            <p className="small muted" style={{ margin: 0 }}>Publish the ad on your own ad account, then record it here to get a tracked link. Publishing from here comes with the ads connection.</p>
            {ready.map((d) => (
              <article key={d.id} className="panel" style={{ padding: 16 }} aria-label={d.headline}>
                <div className="stack s8">
                  <b>{d.headline}</b>
                  <span className="small">{d.body}</span>
                  <span className="small muted">Tested option: {d.optionLabel} · approved {when(d.createdAt)}</span>
                  {canLaunch ? <LaunchForm draftId={d.id} headline={d.headline} /> : <span className="small muted">A marketing lead or the owner records the launch.</span>}
                </div>
              </article>
            ))}
          </div>
        </section>
      )}

      {live.length > 0 && (
        <section className="panel" aria-labelledby="h-live">
          <div className="panel-h"><h2 className="h2" id="h-live">Launched ads</h2></div>
          <div className="tbl-wrap" role="region" aria-label="Launched ads" tabIndex={0}><table className="tbl"><thead><tr>
            <th>Ad</th><th>Where</th><th>Impressions</th><th>Click rate</th><th>Conversions</th><th>Spend</th><th>Status</th>
          </tr></thead><tbody>
            {live.map((l) => (
              <tr key={l.id}>
                <td><b>{l.headline}</b><small className="muted" style={{ display: "block" }}>since {l.startedOn}{l.stoppedOn ? ` · stopped ${l.stoppedOn}` : ""}</small></td>
                <td>{l.channelLabel}</td>
                <td>{num(l.totals.impressions)}</td>
                <td>{pct(l.ctr)}</td>
                <td>{num(l.totals.conversions)}{l.costPerConversionCents !== null && <small className="muted" style={{ display: "block" }}>{dollars(l.costPerConversionCents)} each</small>}</td>
                <td>{dollars(l.totals.spendCents)}</td>
                <td><span className={"st " + (l.status === "live" ? "ok" : "off")}>{l.status === "live" ? "Live" : "Stopped"}</span></td>
              </tr>))}
          </tbody></table></div>
        </section>
      )}

      {live.map((l) => (
        <section key={l.id} className="panel" aria-labelledby={`h-${l.id}`}>
          <div className="panel-h"><h2 className="h2" id={`h-${l.id}`}>{l.headline} · {l.channelLabel}</h2>
            {canLaunch && l.status === "live" && <StopButton launchId={l.id} headline={l.headline} />}</div>
          <div className="pad stack s16">
            <div className="small"><span className="muted">Tracked link: </span><code style={{ fontFamily: "var(--mono)", wordBreak: "break-all" }}>{l.trackedUrl}</code></div>
            {l.results.length > 0 ? (
              <div className="tbl-wrap" role="region" aria-label={`Results for ${l.headline}`} tabIndex={0}><table className="tbl"><thead><tr>
                <th>Days</th><th>Impressions</th><th>Clicks</th><th>Conversions</th><th>Spend</th>
              </tr></thead><tbody>
                {l.results.map((r) => (
                  <tr key={r.periodStart}><td>{r.periodStart === r.periodEnd ? r.periodStart : `${r.periodStart} to ${r.periodEnd}`}</td>
                    <td>{num(r.impressions)}</td><td>{num(r.clicks)}</td><td>{num(r.conversions)}</td><td>{dollars(r.spendCents)}</td></tr>))}
              </tbody></table></div>
            ) : <p className="small muted" style={{ margin: 0 }}>No results yet. Add them as they come in; Learning scores an ad once it has 1,000 impressions.</p>}
            {(l.status === "live" || !l.results.length) && <ResultsForm launchId={l.id} startedOn={l.startedOn} />}
          </div>
        </section>
      ))}

      {waiting.length > 0 && (
        <section className="panel" aria-labelledby="h-waiting">
          <div className="panel-h"><h2 className="h2" id="h-waiting">Waiting for approval</h2></div>
          <div className="list">{waiting.map((d) => (
            <div key={d.id} className="li"><span className="grow"><b>{d.headline}</b><small>{d.optionLabel} · {when(d.createdAt)}</small></span><span className="st warn">Waiting</span></div>))}
          </div>
        </section>
      )}
    </div>
  );
}
