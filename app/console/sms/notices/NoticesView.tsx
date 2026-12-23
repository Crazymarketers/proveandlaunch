/**
 * Console SMS banners and alert levels (client). Everything typed here is only a request: the server checks the
 * permission, the banner's length and link (a page in SMS or https only), the time window and the levels, and audits.
 */
"use client";
import { useState, type ReactNode } from "react";
import { useRun } from "@/components/console/useRun";
import { FormDialog, FIELDS_GRID, runForm, type FormError } from "@/components/console/FormDialog";
import type { ConsoleBanner, NoticeSettings } from "@/products/messaging/messaging";
import { endBanner, saveBanner, setNoticeSettings } from "../actions";

const TONE: Record<ConsoleBanner["tone"], [string, string]> = { issue: ["Delivery problem", "warn"], info: ["News", ""], promo: ["Offer", "ok"] };
const when = (d: Date | string) => new Date(d).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const whole = (v: string) => v.replace(/[^0-9]/g, "");
const credits = (c: number | null) => (c == null ? "Off" : `${c.toLocaleString("en-GB")} credits`);

/** Renders the page. */
export function NoticesView({ banners, settings, businesses, tabs }: { banners: ConsoleBanner[]; settings: NoticeSettings; businesses: { id: string; name: string }[]; tabs: ReactNode }) {
  const { run, fire } = useRun();
  const [posting, setPosting] = useState(false);
  const [levels, setLevels] = useState(false);
  const names = new Map(businesses.map((b) => [b.id, b.name]));
  const live = banners.filter((b) => b.live);
  return (
    <>
      <div className="ph"><div className="ph-l"><span className="eyebrow">SMS gateway</span><h1 className="display d-m">Banners & alerts</h1>
        <p className="lede">Tell businesses about a delivery problem, news or an offer, and choose when big spending alerts us.</p></div>
        <div className="ph-r"><button type="button" className="btn lime" onClick={() => setPosting(true)}>Post a banner</button></div></div>
      {tabs}
      <section className="panel" aria-labelledby="bn-h"><div className="panel-h"><h2 className="h2" id="bn-h">Banners</h2><span className="small muted">{live.length} showing now</span></div>
        {banners.length ? <div className="list">{banners.map((b) => <div className="li" key={b.id}><span className="grow">
          <b className="small"><span className={"st " + TONE[b.tone][1]}>{TONE[b.tone][0]}</span> {b.text}</b>
          <small>{b.tenantIds ? `${b.tenantIds.length} ${b.tenantIds.length === 1 ? "business" : "businesses"}: ${b.tenantIds.slice(0, 3).map((id) => names.get(id) ?? "a business").join(", ")}${b.tenantIds.length > 3 ? "…" : ""}` : "Every business with SMS"}
            {" · "}{when(b.startsAt)} to {when(b.endedAt ?? b.endsAt)}{b.endedAt ? " (taken down)" : b.live ? " · showing" : new Date(b.startsAt) > new Date() ? " · not started" : " · ended"}</small></span>
          {b.live || (!b.endedAt && new Date(b.startsAt) > new Date()) ? <button type="button" className="btn ghost sm" onClick={() => fire(endBanner({ id: b.id }))} aria-label={`Take down: ${b.text}`}>Take down</button> : null}</div>)}</div>
          : <div className="pad empty"><span className="small">No banners yet. Post one when a network is slow or you have news for everyone.</span>
            <button type="button" className="btn ghost" onClick={() => setPosting(true)}>Post a banner</button></div>}
      </section>
      <section className="panel" aria-labelledby="lv-h"><div className="panel-h"><h2 className="h2" id="lv-h">Alert levels</h2>
        <button type="button" className="btn ghost sm" onClick={() => setLevels(true)}>Change</button></div>
        <div className="list">
          <div className="li"><span className="grow"><b className="small">One campaign over</b><small>Raises an alert under Security when a campaign expected to cost more is started.</small></span><span className="num small">{credits(settings.campaignOverCredits)}</span></div>
          <div className="li"><span className="grow"><b className="small">One business’s day over</b><small>Checked hourly against what a business was charged for texts today (UTC).</small></span><span className="num small">{credits(settings.dayOverCredits)}</span></div>
          <div className="li"><span className="grow"><b className="small">Standard low balance</b><small>Owners who haven’t chosen their own level are told under Notices when their balance is below this.</small></span><span className="num small">{credits(settings.lowBalanceCredits)}</span></div>
        </div>
      </section>
      {posting && <PostDialog businesses={businesses} onClose={() => setPosting(false)} submit={(v) => runForm(run, saveBanner(v), () => setPosting(false))} />}
      {levels && <LevelsDialog s={settings} onClose={() => setLevels(false)} submit={(v) => runForm(run, setNoticeSettings(v), () => setLevels(false))} />}
    </>
  );
}

function PostDialog({ businesses, onClose, submit }: { businesses: { id: string; name: string }[]; onClose: () => void; submit: (v: Record<string, unknown>) => Promise<FormError> }) {
  const [f, setF] = useState({ tone: "issue", text: "", link: "", hours: "24", everyone: true });
  const [chosen, setChosen] = useState<string[]>([]);
  const [q, setQ] = useState("");
  const shown = businesses.filter((b) => b.name.toLowerCase().includes(q.trim().toLowerCase())).slice(0, 30);
  return (
    <FormDialog eyebrow="Banners" title="Post a banner" verb="Post banner" wide onClose={onClose}
      onSubmit={() => (!f.everyone && !chosen.length ? Promise.resolve({ error: "Choose at least one business, or show it to everyone.", field: "tenantIds" })
        : submit({ tone: f.tone, text: f.text.trim(), link: f.link.trim(), hours: Number(f.hours || 0), ...(f.everyone ? {} : { tenantIds: chosen }) }))}>
      <div style={FIELDS_GRID}>
        <div className="field"><label htmlFor="bn-t">Kind</label><select id="bn-t" name="tone" className="select" value={f.tone} onChange={(e) => setF({ ...f, tone: e.target.value })}>
          <option value="issue">Delivery problem (can’t be hidden)</option><option value="info">News</option><option value="promo">Offer</option></select></div>
        <div className="field"><label htmlFor="bn-h">Show for (hours)</label><input id="bn-h" name="hours" className="input num" inputMode="numeric" value={f.hours} onChange={(e) => setF({ ...f, hours: whole(e.target.value) })} />
          <small className="muted">1 to 2,160 (90 days).</small></div>
      </div>
      <div className="field"><label htmlFor="bn-x">Banner</label><textarea id="bn-x" name="text" className="input" rows={3} maxLength={280} value={f.text} onChange={(e) => setF({ ...f, text: e.target.value })} />
        <small className="muted">Plain words, no partner names. {280 - f.text.length} characters left.</small></div>
      <div className="field"><label htmlFor="bn-l">Link (optional)</label><input id="bn-l" name="link" className="input" placeholder="/sms/wallet" value={f.link} onChange={(e) => setF({ ...f, link: e.target.value })} />
        <small className="muted">A page in SMS, starting /sms, or an https:// address.</small></div>
      <label className="check small"><input type="checkbox" checked={f.everyone} onChange={(e) => setF({ ...f, everyone: e.target.checked })} /> Show to every business with SMS</label>
      {!f.everyone && <fieldset className="stack s8" style={{ border: 0, padding: 0 }}><legend className="small">Businesses ({chosen.length} chosen)</legend>
        <label htmlFor="bn-q" className="sr-only">Find a business</label><input id="bn-q" className="input" placeholder="Find a business" value={q} onChange={(e) => setQ(e.target.value)} />
        {shown.map((b) => <label key={b.id} className="check small"><input type="checkbox" checked={chosen.includes(b.id)} onChange={(e) => setChosen(e.target.checked ? [...chosen, b.id] : chosen.filter((x) => x !== b.id))} /> {b.name}</label>)}
      </fieldset>}
    </FormDialog>
  );
}

function LevelsDialog({ s, onClose, submit }: { s: NoticeSettings; onClose: () => void; submit: (v: NoticeSettings) => Promise<FormError> }) {
  const [f, setF] = useState({ c: s.campaignOverCredits ? String(s.campaignOverCredits) : "", d: s.dayOverCredits ? String(s.dayOverCredits) : "", l: s.lowBalanceCredits ? String(s.lowBalanceCredits) : "" });
  const num = (v: string) => (v ? Number(v) : null);
  return (
    <FormDialog eyebrow="Alerts" title="Alert levels" verb="Save levels" onClose={onClose}
      onSubmit={() => submit({ campaignOverCredits: num(f.c), dayOverCredits: num(f.d), lowBalanceCredits: num(f.l) })}>
      <div className="field"><label htmlFor="lv-c">One campaign over (credits)</label><input id="lv-c" name="campaign" className="input num" inputMode="numeric" value={f.c} onChange={(e) => setF({ ...f, c: whole(e.target.value) })} /></div>
      <div className="field"><label htmlFor="lv-d">One business’s day over (credits)</label><input id="lv-d" name="day" className="input num" inputMode="numeric" value={f.d} onChange={(e) => setF({ ...f, d: whole(e.target.value) })} /></div>
      <div className="field"><label htmlFor="lv-l">Standard low balance (credits)</label><input id="lv-l" name="low" className="input num" inputMode="numeric" value={f.l} onChange={(e) => setF({ ...f, l: whole(e.target.value) })} />
        <small className="muted">Leave any of these empty to turn it off.</small></div>
    </FormDialog>
  );
}
