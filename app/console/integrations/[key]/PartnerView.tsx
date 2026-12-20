/**
 * One partner's console page (Console → Integrations → partner): status, masked key, live check, routing and
 * usage. Super admin only. Data arrives shaped and masked on the server; every change goes through a server action.
 */
"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { useRun } from "@/components/console/useRun";
import { num } from "@/shared/format";
import { cleanPartnerKey, partnerKeyProblem } from "@/shared/security/partner-key";
import { beginPartnerSignIn, checkPartnerSignIn, checkProviderKey, researchModelOptions, rotateKey, setMailWebhookSecret, setProviderKey, setProviderPaused, setResearchModel, setSpendCap, signOutPartner, syncProviderNow } from "../../actions";
import { partnerCls } from "../../products/ProductsView";
import { partnerHref } from "../IntegrationsView";

/** Everything one partner's console page shows, shaped on the server. Keys appear masked only. */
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
  /** Research AI model only: the address and model names every research engine uses (the key stays in the vault). */
  researchModel?: ResearchModelProps | null;
  /** Stripe and the assistant's model: the key is a Worker secret, so the card checks it but can't take a new one. */
  serverSecret?: ServerSecretProps | null;
  /** Partners the platform can connect by signing in instead of pasting a key (Resend, Telnyx, Apollo once approved). */
  signIn?: SignInProps | null;
  /** Google, Microsoft, RingCentral: whether the app's client ID (a Worker secret) is set, and the callbacks to register. */
  appClient?: { env: string; set: boolean; callbacks: string[] } | null;
  /** Personal assistant tools only: what stands between the tool and real use (it has no demo data to fall back on). */
  assistantNext?: string | null;
};
type SignInProps = {
  ready: boolean; clientIdEnv: string; clientSecretEnv: string; callback: string; setup: string;
  state: { status: "active" | "needs_reconnect"; since: string; scopes: string } | null;
  /** What just happened, when the partner has sent the super admin back here. */
  result: string | null;
};
type ServerSecretProps = { envName: string; where: string; switchedOn: boolean | null; switchLabel: string | null };

type Check = { state: "idle" } | { state: "checking"; value: string } | { state: "ok" | "bad" | "unknown"; value: string; note: string };
type ResearchModelProps = { baseUrl: string; chatModel: string; embeddingModel: string; saved: boolean };

/**
 * Console → one partner: status, key (paste, check, rotate, revoke), usage, errors, which businesses use it, and its
 * sign-in or webhook settings.
 */
export function PartnerView({ p, options, kpis, errors, businesses, keyInfo, mailHook, researchModel, serverSecret, signIn, appClient, assistantNext }: PartnerProps) {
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
    // Spaces and line breaks a copy adds are dropped; any length up to 16,384 characters is checked.
    const v = cleanPartnerKey(raw);
    if (partnerKeyProblem(v)) { seq.current++; setCheck({ state: "idle" }); return; }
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
    const v = cleanPartnerKey(secret);
    const problem = partnerKeyProblem(v);
    if (problem) return setKe(problem);
    const c = check.state !== "idle" && check.state !== "checking" && check.value === v ? check : await test(v);
    // A refused key is never saved (its reason is already showing). One that couldn't be checked can still be connected.
    if (c.state !== "ok" && c.state !== "unknown") return;
    const unchecked = c.state === "unknown" ? " It couldn’t be checked yet, so it shows as not checked until Check saved key gets through." : "";
    ask({ title: p.hasKey ? `Replace the ${p.name} key?` : `Connect the ${p.name} key?`, description: (p.hasKey ? "The old key keeps working for 24 hours, so nothing stops." : "It’s encrypted on our servers and can’t be viewed again.") + unchecked,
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
          {!serverSecret && <button type="button" className={"btn" + (p.paused ? " lime" : " danger")} onClick={pause}>{p.paused ? "Resume provider" : "Pause provider"}</button>}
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
            {p.hasKey && p.keyCheck && <div className="kv"><span>Last check</span><b><span className={"st " + (p.keyCheck.ok ? "ok" : "bad")}>{signIn?.state ? (p.keyCheck.ok ? "Sign-in works" : "Sign-in refused") : p.keyCheck.ok ? "Key works" : "Key refused"}</span></b></div>}
            {p.hasKey && p.keyCheck && <span className="small muted">{p.keyCheck.note} · {p.keyCheck.when}</span>}
            {researchModel ? <ResearchModel name={p.name} hasKey={p.hasKey} model={researchModel} onRecheck={recheck} />
              : serverSecret ? <ServerSecretKey name={p.name} hasKey={p.hasKey} isStripe={p.key === "Stripe"} s={serverSecret} onCheck={recheck} />
              : p.liveAdapter ? (<>
              {signIn && <SignIn name={p.name} k={p.key} s={signIn} />}
              {signIn && <span className="small muted">{signIn.state ? `A pasted key is only used if you sign out of ${p.name}.` : "Or paste a key instead."}</span>}
              {appClient && (appClient.set
                ? <div className="kv"><span>App client ID</span><b><span className="st ok">Set</span></b></div>
                : <div className="stack" style={{ gap: 4 }}><div className="kv"><span>App client ID</span><b><span className="st warn">Not set</span></b></div>
                  <span className="small">Add <span className="num" translate="no">{appClient.env}</span> (the app’s client ID) in Cloudflare → Workers → proveandlaunch → Settings → Variables and secrets, type Secret. The secret below can’t be checked until it’s there.</span></div>)}
              {appClient && <span className="small muted">Callback addresses to add in {p.name}’s app settings: {appClient.callbacks.map((c, i) => <span key={c}>{i ? ", " : ""}<span className="num" style={{ overflowWrap: "anywhere" }} translate="no">{c}</span></span>)}</span>}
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
              {p.hasKey && !signIn?.state && <button type="button" className="btn ghost" onClick={recheck}>Check saved key</button>}
              {p.live && p.hasKey && !p.appSecret && <button type="button" className="btn ghost" onClick={sync}>Sync now</button>}
              {assistantNext ? <span className="small muted">{assistantNext}</span>
                : !p.live && <span className="small muted">Built-in data is used until the live connection is switched on.</span>}
            </>) : p.platformKey && <button type="button" className="btn ghost" onClick={rotate}>Rotate key</button>}
            {!serverSecret && <span className="small muted">Shown masked. The full key can’t be viewed again.</span>}
            {p.key === "Telnyx" && <Link className="btn ghost" href="/console/integrations/calling">Webhook key, Do Not Call list and texting registrations</Link>}</div></section>
          {mailHook && <MailWebhook saved={mailHook.saved} />}
          {p.key !== "Stripe" && <section className="panel"><div className="panel-h"><h2 className="h2">Monthly spending cap</h2></div><div className="pad stack">
            <div className="field"><label htmlFor="cap">Cap in dollars</label>
              <input id="cap" className="input num" inputMode="numeric" autoComplete="off" placeholder="12,000…" value={cap ?? (p.capDollars ? String(p.capDollars) : "")} aria-invalid={!!ce} aria-describedby={ce ? "ce" : undefined}
                onChange={(e) => { setCap(e.target.value.replace(/[^0-9]/g, "")); setCe(""); }} />
              {ce && <p className="ferr" id="ce" role="alert">{ce}</p>}</div>
            <button type="button" className="btn lime" onClick={saveCap}>Save cap</button>
            <span className="small muted">{p.capDollars ? `$${num(p.capDollars)} cap · ${Math.round((p.cost / p.capDollars) * 100)}% used` : "No cap yet. At the cap, work moves to the backup."}</span>
          </div></section>}
        </div>
      </div>
      {dialog}
    </>
  );
}

/**
 * The research engines' AI model. One key, address and pair of model names for all four engines; the app sends them
 * with each run. The key field is empty after a save: the key can't be viewed again, only replaced.
 */
function ResearchModel({ name, hasKey, model, onRecheck }: { name: string; hasKey: boolean; model: ResearchModelProps; onRecheck: () => void }) {
  const { run } = useRun();
  const { ask, dialog } = useConfirm();
  const [f, setF] = useState({ baseUrl: model.baseUrl, chatModel: model.chatModel, embeddingModel: model.embeddingModel, secret: "" });
  const [err, setErr] = useState<Partial<Record<keyof typeof f, string>>>({});
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => { setF({ ...f, [k]: e.target.value }); setErr({ ...err, [k]: undefined }); };
  // The models the provider offers, asked with the saved key at the saved address (on open), or with a pasted key at the
  // address typed above it. Free and read-only; the list fills the pickers under the model fields.
  type Models = { state: "idle" | "loading" } | { state: "ok"; list: string[]; note: string } | { state: "bad"; note: string };
  const [models, setModels] = useState<Models>(() => (hasKey && model.saved ? { state: "loading" } : { state: "idle" }));
  const answer = (r: Awaited<ReturnType<typeof researchModelOptions>>): Models => (r.ok ? { state: "ok", list: r.models ?? [], note: r.message } : { state: "bad", note: r.error });
  const failed: Models = { state: "bad", note: "That didn’t go through. Try again." };
  const loadModels = (withPasted: boolean) => {
    setModels({ state: "loading" });
    researchModelOptions(withPasted ? { baseUrl: f.baseUrl.trim(), secret: cleanPartnerKey(f.secret) } : {}).then((r) => setModels(answer(r)), () => setModels(failed));
  };
  // On open, with the saved key at the saved address.
  useEffect(() => {
    if (!hasKey || !model.saved) return;
    let live = true;
    researchModelOptions({}).then((r) => { if (live) setModels(answer(r)); }, () => { if (live) setModels(failed); });
    return () => { live = false; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const list = models.state === "ok" ? models.list : [];
  const embeds = list.filter((m) => /embed/i.test(m));
  const chats = list.filter((m) => !/embed|whisper|tts|dall-e|moderation|transcri/i.test(m));
  const save = () => {
    const e: typeof err = {};
    if (!/^https:\/\/\S+$/.test(f.baseUrl.trim())) e.baseUrl = "Use the provider’s https address, like https://api.openai.com/v1.";
    if (!f.chatModel.trim()) e.chatModel = "Enter the model name, like gpt-4o-mini.";
    const secret = cleanPartnerKey(f.secret);
    if (!hasKey && !secret) e.secret = "Paste the key from your AI provider’s settings.";
    else if (secret && partnerKeyProblem(secret)) e.secret = partnerKeyProblem(secret)!;
    setErr(e);
    if (Object.keys(e).length) return;
    ask({ title: `Save the ${name}?`, description: secret ? (hasKey ? "The old key keeps working for 24 hours, so runs in progress finish." : "The key is encrypted on our servers and can’t be viewed again.") : "Research runs started from now on use these settings.",
      verb: "Save model", needReason: true },
      async (reason) => {
        const out = await run(setResearchModel({ baseUrl: f.baseUrl.trim(), chatModel: f.chatModel.trim(), embeddingModel: f.embeddingModel.trim(), secret, reason }), { onOk: () => setF({ ...f, secret: "" }) });
        if (out) setErr({ secret: out });
      });
  };
  const field = (k: keyof typeof f, label: string, hint: string | null, extra: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <div className="field"><label htmlFor={`rm-${k}`}>{label}</label>
      <input id={`rm-${k}`} className="input num" autoComplete="off" spellCheck={false} value={f[k]} onChange={set(k)} aria-invalid={!!err[k]}
        aria-describedby={[err[k] ? `rm-${k}-e` : "", hint ? `rm-${k}-h` : ""].filter(Boolean).join(" ") || undefined} {...extra} />
      {hint && <span className="small muted" id={`rm-${k}-h`}>{hint}</span>}
      {err[k] && <p className="ferr" id={`rm-${k}-e`} role="alert">{err[k]}</p>}</div>
  );
  return (
    <>
      <span className="small muted">All research engines use this model, and so does seeing and listening: it reads pictures and video frames, so pick one that accepts images. Speech is written out on our own servers. Runs only start once it’s saved.</span>
      {field("baseUrl", "Address", "Any provider with the OpenAI API format.", { type: "url", inputMode: "url" })}
      {field("chatModel", "Model", "Must accept images (vision) for picture, video and sound research.", { list: chats.length ? "rm-chat-models" : undefined })}
      {chats.length > 0 && <Picker id="rm-chat-pick" label={`Pick from ${chats.length} model${chats.length === 1 ? "" : "s"} this provider offers`} options={chats} value={f.chatModel} onPick={(v) => setF({ ...f, chatModel: v })} />}
      {field("embeddingModel", "Embedding model", "Leave empty if the provider has none. Some tests need one.", { list: embeds.length ? "rm-embed-models" : undefined })}
      {embeds.length > 0 && <Picker id="rm-embed-pick" label={`Pick from ${embeds.length} embedding model${embeds.length === 1 ? "" : "s"}`} options={embeds} value={f.embeddingModel} onPick={(v) => setF({ ...f, embeddingModel: v })} />}
      <datalist id="rm-chat-models">{chats.map((m) => <option key={m} value={m} />)}</datalist>
      <datalist id="rm-embed-models">{embeds.map((m) => <option key={m} value={m} />)}</datalist>
      <div aria-live="polite">
        {models.state === "loading" ? <span className="st warn">Getting the model list…</span>
          : models.state === "ok" ? <span className="small muted">{models.note}</span>
          : models.state === "bad" ? <span className="ferr">{models.note}</span>
          : <span className="small muted">{hasKey ? "Show the models this provider offers to pick one." : "Paste the key below, then show the models this provider offers."}</span>}
      </div>
      {field("secret", hasKey ? "Paste a new key" : "Paste the key", hasKey ? "Leave empty to keep the current key. The key is checked with the provider when you save." : "It’s checked with the provider when you save.",
        { type: "password", name: "research-model-key", autoComplete: "one-time-code", "data-1p-ignore": "true", "data-lpignore": "true", "data-bwignore": "true", "data-form-type": "other" } as React.InputHTMLAttributes<HTMLInputElement>)}
      <button type="button" className="btn ghost" disabled={models.state === "loading" || (!hasKey && f.secret.trim().length < 16)}
        onClick={() => loadModels(f.secret.trim().length >= 16)}>{models.state === "ok" ? "Refresh model list" : "Show available models"}</button>
      <button type="button" className="btn lime" onClick={save}>Save model</button>
      {hasKey && <button type="button" className="btn ghost" onClick={onRecheck}>Check saved key</button>}
      {dialog}
    </>
  );
}

/**
 * A key kept as a Cloudflare Worker secret (platform Stripe, the assistant's AI model). It never sits in the database and
 * can't be pasted here; the card says whether it's set, checks it with the provider and says where to change it.
 */
function ServerSecretKey({ name, hasKey, isStripe, s, onCheck }: { name: string; hasKey: boolean; isStripe: boolean; s: ServerSecretProps; onCheck: () => void }) {
  return (
    <>
      {hasKey ? <button type="button" className="btn ghost" onClick={onCheck}>Check key with {name}</button>
        : <span className="st warn">Not set</span>}
      {s.switchLabel && s.switchedOn === false && <span className="small muted">Not switched on: set {s.switchLabel.replace(" is set to ", "=")} to use the key. Until then salespeople get the built-in demo writer.</span>}
      <span className="small muted">
        This key is kept as a server secret, outside the database, so it can’t be pasted here or viewed again. To {hasKey ? "change" : "add"} it, create a key with {name}, then set <span className="num" translate="no">{s.envName}</span> in {s.where}. Check it here afterwards.
      </span>
      {isStripe && <span className="small muted">Test keys only until go-live: a live key is refused until the go-live checklist is signed off.</span>}
    </>
  );
}

/** A list of the provider's model names; picking one fills the model field above it. */
function Picker({ id, label, options, value, onPick }: { id: string; label: string; options: string[]; value: string; onPick: (v: string) => void }) {
  return (
    <div className="field"><label htmlFor={id}>{label}</label>
      <select id={id} className="select num" value={options.includes(value) ? value : ""} onChange={(e) => e.target.value && onPick(e.target.value)}>
        <option value="">Choose a model…</option>
        {options.map((m) => <option key={m} value={m}>{m}</option>)}
      </select></div>
  );
}

const SIGN_IN_ERRORS: Record<string, string> = {
  denied: "The sign-in was cancelled or refused, so nothing changed.",
  expired: "The sign-in took longer than 10 minutes. Start it again.",
  mismatch: "That sign-in didn’t start here, so it was ignored. Start it again from this page.",
  scopes: "The sign-in didn’t allow everything we need, so it wasn’t kept. Sign in again and allow every permission asked for.",
  failed: "The partner didn’t complete the sign-in. Try again in a minute.",
  unavailable: "Sign-in isn’t set up for this partner yet.",
};

/**
 * "Sign in with <partner>": the platform's own account connected by signing in, so no key is pasted. The partner's page
 * opens in this tab; after signing in it comes back here with the result. Tokens never reach the browser.
 */
function SignIn({ name, k, s }: { name: string; k: string; s: SignInProps }) {
  const { run } = useRun();
  const { ask, dialog } = useConfirm();
  const [err, setErr] = useState("");
  const [going, setGoing] = useState(false);
  const start = () => ask({ title: `Sign in with ${name}?`, description: `${name}’s sign-in page opens here. Approve access there and you’ll come straight back. Calls to ${name} then use this sign-in instead of a pasted key.`,
    verb: `Continue to ${name}`, needReason: true },
    async (reason) => {
      setErr(""); setGoing(true);
      try {
        const r = await beginPartnerSignIn({ key: k, reason });
        const url = r.ok ? r.data?.url : null;
        if (typeof url === "string" && /^https:\/\//.test(url)) { window.location.assign(url); return; }
        setErr(r.ok ? "That didn’t go through. Try again." : r.error);
      } catch { setErr("That didn’t go through. Try again."); }
      setGoing(false);
    });
  const signOut = () => ask({ title: `Sign out of ${name}?`, description: `We end the sign-in at ${name} and delete it here. A pasted key, if there is one, takes over.`, verb: "Sign out", danger: true, needReason: true },
    (reason) => run(signOutPartner({ key: k, reason })));
  const check = () => run(checkPartnerSignIn({ key: k }));
  const reconnect = s.state?.status === "needs_reconnect";
  return (
    <div className="stack" style={{ gap: 8 }}>
      <div aria-live="polite">
        {s.result === "ok" ? <p className="small" role="status"><span className="st ok">Signed in</span> {name} is connected. Its calls now use this sign-in.</p>
          : s.result ? <p className="ferr" role="alert">{SIGN_IN_ERRORS[s.result] ?? SIGN_IN_ERRORS.failed}</p> : null}
        {err && <p className="ferr" role="alert">{err}</p>}
      </div>
      {s.state ? (<>
        <div className="kv"><span>Sign-in</span><b><span className={"st " + (reconnect ? "bad" : "ok")}>{reconnect ? "Sign in again" : "Signed in"}</span></b></div>
        <span className="small muted">Signed in {s.state.since}. Access: <span className="num" translate="no">{s.state.scopes}</span>.</span>
        {reconnect ? <button type="button" className="btn" onClick={start} disabled={going || !s.ready}>{going ? "Opening…" : `Sign in again with ${name}`}</button>
          : <button type="button" className="btn ghost" onClick={check}>Check sign-in</button>}
        <button type="button" className="btn danger" onClick={signOut}>Sign out of {name}</button>
      </>) : s.ready ? (
        <button type="button" className="btn" onClick={start} disabled={going}>{going ? "Opening…" : `Sign in with ${name}`}</button>
      ) : (<>
        <div className="kv"><span>Sign-in</span><b><span className="st warn">Not set up</span></b></div>
        <span className="small muted">
          To sign in instead of pasting a key: {s.setup} Then set <span className="num" translate="no">{s.clientIdEnv}</span> and <span className="num" translate="no">{s.clientSecretEnv}</span> as secrets in Cloudflare. Callback address: <span className="num" style={{ overflowWrap: "anywhere" }} translate="no">{s.callback}</span>
        </span>
      </>)}
      {dialog}
    </div>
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
