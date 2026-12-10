"use client";
import { useRef, useState } from "react";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { useRun } from "@/components/console/useRun";
import * as A from "../actions";

/**
 * Settings → Branding → "Your branded app" (white-label). The owner sets the app's name, two colours and a logo. The
 * custom address and the Powered by line are set by the platform, so they only show here as read-only facts.
 * Text colours on the brand colours are chosen on the server for contrast; the preview uses the same rule.
 */
export type BrandedAppView = {
  appName: string; brandColour: string; accentColour: string; logo: string | null;
  customDomain: string | null; domainStatus: "none" | "pending" | "live"; poweredBy: boolean; platformName: string;
} | null;

const MAX_NAME = 40;
const MAX_KB = 100;

/** Same rule as textOn() on the server: whichever of ink or white gives more contrast. */
function textOn(hex: string): string {
  const lin = (c: number) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
  const h = hex.replace("#", "");
  const L = 0.2126 * lin(parseInt(h.slice(0, 2), 16)) + 0.7152 * lin(parseInt(h.slice(2, 4), 16)) + 0.0722 * lin(parseInt(h.slice(4, 6), 16));
  return (L + 0.05) / 0.05 >= 1.05 / (L + 0.05) ? "#111111" : "#FFFFFF";
}

export function BrandedAppPanel({ data }: { data: BrandedAppView }) {
  const { run, pending } = useRun();
  const { ask, dialog } = useConfirm();
  const [name, setName] = useState(data?.appName ?? "");
  const [brand, setBrand] = useState(data?.brandColour ?? "#111111");
  const [accent, setAccent] = useState(data?.accentColour ?? "#D5F500");
  const [err, setErr] = useState<{ field: string; msg: string } | null>(null);
  const file = useRef<HTMLInputElement>(null);

  if (data === null) {
    return <section className="panel pad"><p className="ferr" role="alert" style={{ margin: 0 }}>We couldn’t load your branded app. Nothing was changed. Reload the page to try again.</p></section>;
  }
  const dirty = name !== data.appName || brand.toUpperCase() !== data.brandColour.toUpperCase() || accent.toUpperCase() !== data.accentColour.toUpperCase();
  const fe = (f: string) => (err?.field === f ? err.msg : "");

  const save = () => {
    if (name.trim().length > MAX_NAME) return setErr({ field: "appName", msg: `Use ${MAX_NAME} characters or fewer.` });
    const go = () => run(A.saveAppLook({ appName: name, brandColour: brand, accentColour: accent }), { onOk: () => setErr(null), onFail: (r) => setErr({ field: r.field ?? "appName", msg: r.error }) });
    if (!name.trim() && data.appName) {
      return ask({ title: "Turn your branded app off?", description: "Everyone goes back to the standard look. Your colours and logo are kept for next time.", verb: "Turn it off" }, go);
    }
    return go();
  };
  const upload = async (f: File | undefined) => {
    if (!f) return;
    if (f.size > MAX_KB * 1024) { setErr({ field: "appLogo", msg: `Use an image of ${MAX_KB} KB or less.` }); return; }
    const form = new FormData(); form.set("logo", f);
    await run(A.uploadAppLogo(form), { onOk: () => setErr(null), onFail: (r) => setErr({ field: "appLogo", msg: r.error }) });
    if (file.current) file.current.value = "";
  };
  const removeLogo = () => ask({ title: "Remove your logo?", description: "Your app name shows in its place.", verb: "Remove logo" }, () => run(A.removeAppLogo()));

  const domain = data.customDomain
    ? data.domainStatus === "live" ? <span className="tag ok">Live at {data.customDomain}</span>
      : <span className="tag">{data.customDomain} · being set up</span>
    : <span className="small muted">Your team uses the standard address. Ask us to set up your own, like app.yourbusiness.com.</span>;

  return (
    <div className="split">
      {dialog}
      <section className="panel" aria-labelledby="ba-h">
        <div className="panel-h"><h2 className="h2" id="ba-h">Your branded app</h2></div>
        <div className="pad stack" style={{ gap: 20 }}>
          <div className="field">
            <label htmlFor="ban">App name</label>
            <input id="ban" className="input" value={name} maxLength={MAX_NAME + 10} autoComplete="off" onChange={(e) => { setName(e.target.value); if (err?.field === "appName") setErr(null); }}
              aria-invalid={!!fe("appName")} aria-describedby={fe("appName") ? "banx" : "banh"} />
            {fe("appName") ? <p className="ferr" id="banx" role="alert">{fe("appName")}</p>
              : <span className="small muted" id="banh">Your team sees this name instead of ours. Leave it empty to use the standard look.</span>}
          </div>
          <div className="row" style={{ gap: 20, flexWrap: "wrap" }}>
            <div className="field"><label htmlFor="bab">Main colour</label><div className="row"><input id="bab" className="sw" type="color" value={brand} onChange={(e) => setBrand(e.target.value)} /><span className="num">{brand.toUpperCase()}</span></div></div>
            <div className="field"><label htmlFor="baa">Highlight colour</label><div className="row"><input id="baa" className="sw" type="color" value={accent} onChange={(e) => setAccent(e.target.value)} /><span className="num">{accent.toUpperCase()}</span></div></div>
          </div>
          <div className="field">
            <label htmlFor="bal">Logo</label>
            <input id="bal" ref={file} type="file" accept="image/png,image/jpeg,image/webp" className="input" disabled={pending}
              onChange={(e) => upload(e.target.files?.[0])} aria-invalid={!!fe("appLogo")} aria-describedby={fe("appLogo") ? "balx" : "balh"} />
            {fe("appLogo") ? <p className="ferr" id="balx" role="alert">{fe("appLogo")}</p>
              : <span className="small muted" id="balh">PNG, JPEG or WebP, {MAX_KB} KB at most. It uploads as soon as you choose it.</span>}
            {data.logo && <button type="button" className="btn ghost sm" style={{ alignSelf: "flex-start" }} onClick={removeLogo} disabled={pending}>Remove logo</button>}
          </div>
          <div className="field"><span className="flabel">Your own address</span>{domain}</div>
          <div className="field"><span className="flabel">“Powered by” line</span>
            <span className="small muted">{data.poweredBy ? `A small “Powered by ${data.platformName}” line shows at the bottom of the menu.` : "Hidden."}</span></div>
          <button type="button" className="btn lime" style={{ alignSelf: "flex-start" }} onClick={save} disabled={pending || !dirty} aria-busy={pending}>{pending ? "Saving…" : "Save branded app"}</button>
        </div>
      </section>
      <section className="panel" aria-labelledby="ba-p"><div className="panel-h"><h2 className="h2" id="ba-p">How your team sees it</h2></div>
        <div className="pad"><div className="prev">
          <div style={{ background: brand, color: textOn(brand), padding: 20, display: "flex", alignItems: "center", gap: 12 }}>
            {/* eslint-disable-next-line @next/next/no-img-element -- a data URL from our own server, no optimisation needed */}
            {data.logo ? <img src={data.logo} alt={`${name || data.platformName} logo`} style={{ maxHeight: 32, maxWidth: 140 }} />
              : <span style={{ font: "400 24px/1 Anton, sans-serif", textTransform: "uppercase" }}>{name || data.platformName}</span>}
          </div>
          <div style={{ padding: 20 }} className="stack"><span>Today: 3 things need you.</span>
            <span className="btn" style={{ alignSelf: "flex-start", background: accent, color: textOn(accent), borderColor: accent }}>Review approvals</span>
            {name && data.poweredBy && <span className="small muted">Powered by {data.platformName}</span>}
          </div>
        </div></div>
      </section>
    </div>
  );
}
