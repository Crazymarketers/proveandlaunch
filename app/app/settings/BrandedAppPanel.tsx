/**
 * Settings → Branding → "Your branded app" (white-label). The owner sets the app's name and two colours; the logo is the
 * one uploaded in the Logo field above (LogoField), so there is one logo per business. The
 * custom address and the Powered by line are set by the platform, so they only show here as read-only facts.
 * Text colours on the brand colours are chosen on the server for contrast; the preview uses the same rule.
 */
"use client";
import { useState } from "react";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { useRun } from "@/components/console/useRun";
import * as A from "../actions";

/** What the branded app panel shows, shaped on the server. */
export type BrandedAppView = {
  appName: string; brandColour: string; accentColour: string; logo: string | null;
  customDomain: string | null; domainStatus: "none" | "pending" | "live"; poweredBy: boolean; platformName: string;
} | null;

const MAX_NAME = 40;

/** Same rule as textOn() on the server: whichever of ink or white gives more contrast. */
function textOn(hex: string): string {
  const lin = (c: number) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
  const h = hex.replace("#", "");
  const L = 0.2126 * lin(parseInt(h.slice(0, 2), 16)) + 0.7152 * lin(parseInt(h.slice(2, 4), 16)) + 0.0722 * lin(parseInt(h.slice(4, 6), 16));
  return (L + 0.05) / 0.05 >= 1.05 / (L + 0.05) ? "#111111" : "#FFFFFF";
}

/** Settings → Branding: the branded app's name, colours, logo and own address, for a business with Run. */
export function BrandedAppPanel({ data }: { data: BrandedAppView }) {
  const { run, pending } = useRun();
  const { ask, dialog } = useConfirm();
  const [name, setName] = useState(data?.appName ?? "");
  const [brand, setBrand] = useState(data?.brandColour ?? "#111111");
  const [accent, setAccent] = useState(data?.accentColour ?? "#D5F500");
  const [err, setErr] = useState<{ field: string; msg: string } | null>(null);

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
          <div className="field"><span className="flabel">Logo</span>
            <span className="small muted">{data.logo ? "Uses the logo you uploaded above." : "Upload your logo above. Until then, your app name shows."}</span></div>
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
