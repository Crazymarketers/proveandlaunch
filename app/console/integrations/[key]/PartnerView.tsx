"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { useRun } from "@/components/console/useRun";
import { num } from "@/shared/format";
import { checkProviderKey, rotateKey, setMailWebhookSecret, setProviderKey, setProviderPaused, setSpendCap, syncProviderNow } from "../../actions";
import { partnerCls } from "../../products/ProductsView";
import { partnerHref } from "../IntegrationsView";

export type PartnerProps = {
  p: { key: string; name: string; pillar: string; usedFor: string; seenAs: string; paused: boolean; backup: string; status: string; platformKey: boolean; liveAdapter: boolean; appSecret: boolean; live: boolean; hasKey: boolean; capDollars: number | null; cost: number;
    /** The last check of the saved key with the provider. */
    keyCheck: { ok: boolean; note: string; when: string } | null };
  options: { key: string; name: string }[];
  kpis: (readonly [string, string, string])[];
  errors: { at: string; error: string; business: string; count: number; action: string }[];
  businesses: { id: string; name: string; role: string; used: string; share: string }[];
  keyInfo: (readonly [string, string])[];
  /** Platform email only: whether the delivery-event signing secret is saved. */
  mailHook?: { saved: boolean } | null;
};

type Check = { state: "idle" } | { state: "checking"; value: string } | { state: "ok" | "bad" | "unknown"; value: string; note: string };

export function PartnerView({ p, options, kpis, errors, businesses, keyInfo, mailHook }: PartnerProps) {
  const router = useRouter();
  const { run, fire } = useRun();
  const { ask, dialog } = useConfirm();
  const [cap, setCap] = useState<string | null>(null);
  const [ce, setCe] = useState("");
  const [secret, setSecret] = useState("");
  const [ke, setKe] = useState("");
  const [check, setCheck] = useState<Check>({ state: "idle" });
  const seq = useRef(0);

  /** Asks the provider whether a pasted key works (a free check; nothing is saved). The newest check wins. */
  const test = async (v: string): Promise<Check> => {
    const n = ++seq.current;
    setCheck({ state: "checking", value: v });
    let next: Check;
    try {
      const r = await checkProviderKey({ key: p.key, secret: v });
      next = r.ok ? { state: "ok", value: v, note: r.check?.ok ? r.check.note : r.message }
        : { state: r.check && !r.check.ok && !r.check.refused ? "unknown" : "bad", value: v, note: r.error };
    } catch { next = { state: "unknown", value: v, note: "That didn’t go through. Try again." }; }
    if (n === seq.current) setCheck(next);
    return next;
  };
  // Checks a pasted key as soon as it looks whole, so red or green shows before Connect is pressed.
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onKey = (raw: string) => {
    setSecret(raw); setKe("");
    if (timer.current) clearTimeout(timer.current);
    const v = raw.trim();
    if (v.length < 16 || /\s/.test(v)) { seq.current++; setCheck({ state: "idle" }); return; }
    timer.current = setTimeout(() => { void test(v); }, 700);
  };
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  const pause = () => {
    if (p.paused) return fire(setProviderPaused({ key: p.key, paused: false }));
    ask({ title: `Pause ${p.name}?`, description: p.backup === "None" ? "There is no backup, so this work waits until you resume." : `Work moves to ${p.backup}. Nothing waiting is lost.`, verb: "Pause provider", danger: true, needReason: true },
      (reason) => run(setProviderPaused({ key: p.key, paused: true, reason }), { undo: () => setProviderPaused({ key: p.key, paused: false }) }));
  };
  const rotate = () => ask({ title: `Rotate the ${p.name} key?`, description: "The old key keeps working for 24 hours, so nothing stops.", verb: "Rotate key", needReason: true, typeToConfirm: p.name },
    (reason) => run(rotateKey({ key: p.key, reason, typed: p.name, requireTyped: true })));
  const connect = async () => {
    const v = secret.trim();
    if (v.length < 16) return setKe("Paste the whole key from the provider’s settings.");
    const c = check.state !== "idle" && check.state !== "checking" && check.value === v ? check : await test(v);
    if (c.state !== "ok") return;
    ask({ title: p.hasKey ? `Replace the ${p.name} key?` : `Connect the ${p.name} key?`, description: p.hasKey ? "The old key keeps working for 24 hours, so nothing stops." : "It’s encrypted on our servers and can’t be viewed again.",
      verb: p.hasKey ? "Replace key" : "Connect key", needReason: true },
      async (reason) => { const err = await run(setProviderKey({ key: p.key, secret: v, reason }), { onOk: () => { onKey(""); } }); if (err) setKe(err); });
  };
  const recheck = () => run(checkProviderKey({ key: p.key }));
  const sync = () => run(syncProviderNow({ key: p.key }));
  const saveCap = async () => {
    const v = parseInt(cap ?? String(p.capDollars ?? ""), 10);
    if (!v) return setCe("Enter a dollar amount, like 12000.");
    const err = await run(setSpendCap({ key: p.key, dollars: v }), { onOk: () => setCap(null) });
    if (err) setCe(err);
  };

  return (
    <>
      <nav className="crumbs" aria-label="Breadcrumb"><Link href="/console/integrations">Integrations</Link></nav>
      <div className="ph">
        <div className="ph-l"><span className="eyebrow">{p.pillar}</span><h1 className="display d-m">{p.name}</h1><p className="lede">{p.usedFor}. Businesses see “{p.seenAs}”.</p></div>
        <div className="ph-r">
          <select className="select" style={{ width: 220 }} aria-label="Choose a provider" value={p.key} onChange={(e) => router.push(partnerHref(e.target.value))}>
            {options.map((o) => <option key={o.key} value={o.key}>{o.name}</option>)}</select>
          <button type="button" className={"btn" + (p.paused ? " lime" : " danger")} onClick={pause}>{p.paused ? "Resume provider" : "Pause provider"}</button>
        </div>
      </div>
      <div className="kpis k4">{kpis.map(([l, v, d]) => <div className="kpi" key={l}><span className="eyebrow">{l}</span><b>{v}</b><span className="delta">{d}</span></div>)}</div>
      <div className="split">
        <div className="stack" style={{ gap: 24 }}>
          <section className="panel"><div className="panel-h"><h2 className="h2">Error log, last 24 hours</h2><Link className="btn ghost sm" href="/console/health">View system health</Link></div>
            {errors.length ? (
              <div className="tbl-wrap" style={{ border: 0 }} role="region" aria-label="Error log" tabIndex={0}><table className="tbl"><thead><tr><th>When</th><th>What happened</th><th>Business</th><th className="r">Times</th><th>What we did</th></tr></thead><tbody>
                {errors.map((r, i) => <tr key={i}><td className="num">{r.at}</td><td>{r.error}</td><td>{r.business}</td><td className="r num">{r.count}</td><td className="muted">{r.action}</td></tr>)}
              </tbody></table></div>
            ) : <div className="empty"><h3 className="h2">No errors today</h3><span className="small">Failed calls to this provider are listed here.</span></div>}
          </section>
          <section className="panel"><div className="panel-h"><h2 className="h2">Businesses using it</h2></div>
            {businesses.length ? (
              <div className="tbl-wrap" style={{ border: 0 }} role="region" aria-label="Businesses using it" tabIndex={0}><table className="tbl"><thead><tr><th>Business</th><th>Set up as</th><th className="r">Credits used</th><th className="r">Share of cost</th></tr></thead><tbody>
                {businesses.map((b) => <tr key={b.id}><td><Link href={`/console/businesses/${b.id}`}>{b.name}</Link></td><td>{b.role}</td><td className="r num">{b.used}</td><td className="r num">{b.share}</td></tr>)}
              </tbody></table></div>
            ) : <div className="empty"><h3 className="h2">No business uses it</h3><span className="small">Choose it for a business in Provider routing.</span><Link className="btn ghost sm" href="/console/routing">Open provider routing</Link></div>}
          </section>
        </div>
        <div className="stack" style={{ gap: 24 }}>
          <section className="panel"><div className="panel-h"><h2 className="h2">Key</h2><span className={partnerCls(p.status)}>{p.status}</span></div><div className="pad stack">
            {keyInfo.map(([l, v]) => <div className="kv" key={l}><span>{l}</span><b className="num" translate="no">{v}</b></div>)}
            {p.liveAdapter ? (<>
              {p.hasKey && p.keyCheck && <div className="kv"><span>Last check</span><b><span className={"st " + (p.keyCheck.ok ? "ok" : "bad")}>{p.keyCheck.ok ? "Key works" : "Key refused"}</span></b></div>}
              {p.hasKey && p.keyCheck && <span className="small muted">{p.keyCheck.note} · {p.keyCheck.when}</span>}
              <div className="field"><label htmlFor="secret">{p.appSecret ? (p.hasKey ? "Paste a new app client secret" : "Paste the app client secret") : p.hasKey ? "Paste a new key" : "Paste the key"}</label>
                {/* Not a password: one-time-code and the ignore hints keep browsers and password managers from filling a saved login here. */}
                <input id="secret" name="provider-key" className="input num" type="password" autoComplete="one-time-code" data-1p-ignore="true" data-lpignore="true" data-bwignore="true" data-form-type="other"
                  spellCheck={false} autoCapitalize="off" autoCorrect="off" value={secret} aria-invalid={!!ke || check.state === "bad"} aria-describedby="secret-check"
                  onChange={(e) => onKey(e.target.value)} />
                <div id="secret-check" aria-live="polite">
                  {ke ? <p className="ferr" role="alert">{ke}</p>
                    : check.state === "checking" ? <span className="st warn">Checking with {p.name}…</span>
                    : check.state === "ok" ? <span className="stack" style={{ gap: 4 }}><span className="st ok">Key works</span><span className="small muted">{check.note}</span></span>
                    : check.state === "bad" ? <span className="stack" style={{ gap: 4 }}><span className="st bad">Key refused</span><span className="ferr">{check.note}</span></span>
                    : check.state === "unknown" ? <span className="stack" style={{ gap: 4 }}><span className="st warn">Couldn’t check</span><span className="small muted">{check.note}</span></span>
                    : null}
                </div></div>
              <button type="button" className="btn ghost" onClick={connect} disabled={check.state === "checking"}>{check.state === "checking" ? "Checking…" : p.hasKey ? "Replace key" : "Connect key"}</button>
              {p.hasKey && <button type="button" className="btn ghost" onClick={recheck}>Check saved key</button>}
              {p.live && p.hasKey && !p.appSecret && <button type="button" className="btn ghost" onClick={sync}>Sync now</button>}
              {!p.live && <span className="small muted">Built-in data is used until the live connection is switched on.</span>}
            </>) : p.platformKey && <button type="button" className="btn ghost" onClick={rotate}>Rotate key</button>}
            <span className="small muted">Shown masked. The full key can’t be viewed again.</span>
            {p.key === "Telnyx" && <Link className="btn ghost" href="/console/integrations/calling">Webhook key, Do Not Call list and texting registrations</Link>}</div></section>
          {mailHook && <MailWebhook saved={mailHook.saved} />}
          <section className="panel"><div className="panel-h"><h2 className="h2">Monthly spending cap</h2></div><div className="pad stack">
            <div className="field"><label htmlFor="cap">Cap in dollars</label>
              <input id="cap" className="input num" inputMode="numeric" autoComplete="off" placeholder="12,000…" value={cap ?? (p.capDollars ? String(p.capDollars) : "")} aria-invalid={!!ce} aria-describedby={ce ? "ce" : undefined}
                onChange={(e) => { setCap(e.target.value.replace(/[^0-9]/g, "")); setCe(""); }} />
              {ce && <p className="ferr" id="ce" role="alert">{ce}</p>}</div>
            <button type="button" className="btn lime" onClick={saveCap}>Save cap</button>
            <span className="small muted">{p.capDollars ? `$${num(p.capDollars)} cap · ${Math.round((p.cost / p.capDollars) * 100)}% used` : "No cap yet. At the cap, work moves to the backup."}</span>
          </div></section>
        </div>
      </div>
      {dialog}
    </>
  );
}

/** Platform email: the secret that signs bounce and complaint events, pasted from the provider's webhook page. */
function MailWebhook({ saved }: { saved: boolean }) {
  const { fire } = useRun();
  const [value, setValue] = useState("");
  const [err, setErr] = useState("");
  const save = () => {
    if (!/^whsec_[A-Za-z0-9+/=]{22,200}$/.test(value.trim())) return setErr("Paste the signing secret from the provider’s webhook page. It starts with whsec_.");
    fire(setMailWebhookSecret({ secret: value.trim() }));
    setValue("");
  };
  return (
    <section className="panel"><div className="panel-h"><h2 className="h2">Delivery events</h2><span className={"st " + (saved ? "ok" : "warn")}>{saved ? "Secret saved" : "Not set"}</span></div><div className="pad stack">
      <span className="small muted">Point the provider’s webhook at /api/webhooks/Resend for bounces, complaints, failures and deliveries. Bounces and complaints raise a security alert.</span>
      <div className="field"><label htmlFor="mailhook">{saved ? "Paste a new signing secret" : "Paste the signing secret"}</label>
        <input id="mailhook" name="mail-signing-secret" className="input num" type="password" autoComplete="one-time-code" data-1p-ignore="true" data-lpignore="true" data-bwignore="true" data-form-type="other" spellCheck={false} value={value} aria-invalid={!!err} aria-describedby={err ? "mailhook-e" : undefined}
          onChange={(e) => { setValue(e.target.value); setErr(""); }} />
        {err && <p className="ferr" id="mailhook-e" role="alert">{err}</p>}</div>
      <button type="button" className="btn ghost" onClick={save}>Save secret</button>
    </div></section>
  );
}
