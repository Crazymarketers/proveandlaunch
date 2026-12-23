/**
 * USSD menus (client; BetaSMS spec phase 5d): the business's menus with their codes and state, the editor with a
 * pretend phone that walks the menu exactly as a real dial would (the same walkUssd the server uses), and what callers
 * typed on one menu. The server re-checks the menu, the permission, the code and the switches; this file only gathers
 * the input.
 */
"use client";
import Link from "next/link";
import { useState } from "react";
import { useRun } from "@/components/console/useRun";
import { FormDialog, runForm, type FormError } from "@/components/console/FormDialog";
import type { UssdMenuRow, UssdSessionRow } from "@/products/messaging/messaging";
import { parseUssdMenu, walkUssd, USSD_SOURCE_MAX } from "@/products/messaging/messaging/ussd-menu";
import { saveUssdMenu, setUssdMenuState } from "../actions";

const n = (x: number) => x.toLocaleString("en-GB");
const when = (d: Date) => new Date(d).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });

/** A starting menu, so a blank page never has to be faced: it shows every kind of line once. */
const STARTER = `[start]
Welcome to our service
1. Opening hours -> hours
2. Ask us to call you -> name

[hours]
Mon-Sat, 8am to 6pm.

[name]
Type your name
? -> thanks

[thanks]
Thank you. We will call you soon.`;

/** What the state of a menu reads as, and its tag. */
function stateOf(m: UssdMenuRow): [string, string] {
  if (m.status === "live" && m.code) return ["Live", "ok"];
  if (m.status === "live") return ["Code taken back", "alert"];
  if (m.status === "off") return ["Switched off", "ghost"];
  if (m.code) return ["Code ready: switch on", "lime"];
  return m.codeRequested ? ["Code asked for", "ink"] : ["Draft", "ghost"];
}

/** Renders the page body. */
export function UssdView({ menus, priceUcr, off, open }: { menus: UssdMenuRow[]; priceUcr: number | null; off: boolean;
  open: { id: string; name: string; sessions: UssdSessionRow[] } | null }) {
  const { run } = useRun();
  const [editing, setEditing] = useState<UssdMenuRow | "new" | null>(null);
  const state = (id: string, to: "request" | "live" | "off") => run(setUssdMenuState({ id, to }));
  const price = priceUcr === null ? null : priceUcr / 1_000_000;
  return (
    <div className="stack s28">
      <div className="ph"><div className="ph-l"><span className="eyebrow">SMS</span><h1 className="display d-m">USSD menus</h1>
        <p className="lede">Menus people dial on any phone, like *347*12#. They pick from your choices or type an answer, and you see what they typed.</p></div>
        <div className="ph-r">{!off && <button type="button" className="btn lime" onClick={() => setEditing("new")}>Make a menu</button>}</div></div>

      {off ? <div className="empty pad"><h3 className="h3">USSD menus are switched off</h3><span className="small">Contact us under Support to turn them back on.</span></div>
        : <p className="small muted">{price === null ? "We haven’t set a price for USSD sessions yet, so menus can’t be dialled. Ask us under Support."
          : `Each dial costs ${n(price)} credit${price === 1 ? "" : "s"}, however many screens the caller goes through. A dial only starts while your balance covers it.`}</p>}

      <section className="panel" aria-labelledby="um-h"><div className="panel-h"><h2 className="h2" id="um-h">Your menus</h2></div>
        {menus.length ? <div className="list">{menus.map((m) => { const [w, tone] = stateOf(m); return (
          <div className="li" key={m.id}><span className="grow">
            <b className="small">{m.name}{m.code && <> · <span className="num">{m.code}</span></>}</b>
            <small>Changed {when(m.updatedAt)} · {n(m.sessions30d)} dial{m.sessions30d === 1 ? "" : "s"} in 30 days</small></span>
            <span className={"tag " + tone}>{w}</span>
            {!off && <span className="row">
              <button type="button" className="btn ghost sm" onClick={() => setEditing(m)}>Edit {m.name}</button>
              {!m.code && !m.codeRequested && <button type="button" className="btn ghost sm" onClick={() => state(m.id, "request")}>Ask for a code</button>}
              {m.code && m.status !== "live" && <button type="button" className="btn ghost sm" onClick={() => state(m.id, "live")}>Switch on</button>}
              {m.status === "live" && <button type="button" className="btn ghost sm" onClick={() => state(m.id, "off")}>Switch off</button>}
              <Link className="btn ghost sm" href={`/sms/ussd?menu=${m.id}`}>See answers</Link></span>}
          </div>); })}</div>
          : <div className="empty pad"><h3 className="h3">No menus yet</h3>
            <span className="small">Write the screens, try them on the pretend phone, then ask us for a code. Once it arrives, switch the menu on.</span>
            {!off && <button type="button" className="btn ghost" onClick={() => setEditing("new")}>Make a menu</button>}</div>}
      </section>

      {open && <section className="panel" aria-labelledby="us-h"><div className="panel-h"><h2 className="h2" id="us-h">Answers to {open.name}</h2>
        <Link className="btn ghost sm" href="/sms/ussd">Close answers</Link></div>
        {open.sessions.length ? <div className="list">{open.sessions.map((s) => (
          <div className="li" key={s.id}><span className="grow">
            <b className="small num">{s.phone}</b>
            <small>{when(s.startedAt)} · {n(s.steps)} step{s.steps === 1 ? "" : "s"}{s.lastScreen ? `, ended on [${s.lastScreen}]` : ""}</small>
            {s.answers.map((a) => <small key={a.screen}>[{a.screen}] {a.answer}</small>)}</span></div>))}</div>
          : <div className="empty pad"><h3 className="h3">No dials yet</h3><span className="small">When people dial this menu’s code, each dial and what they typed shows here. Dials are kept 90 days.</span></div>}
      </section>}

      {editing && <EditDialog menu={editing === "new" ? null : editing} onClose={() => setEditing(null)}
        submit={(v) => runForm(run, saveUssdMenu(v), () => setEditing(null))} />}
    </div>
  );
}

function EditDialog({ menu, onClose, submit }: { menu: UssdMenuRow | null; onClose: () => void;
  submit: (v: { id?: string; name: string; source: string }) => Promise<FormError> }) {
  const [name, setName] = useState(menu?.name ?? "");
  const [source, setSource] = useState(menu?.source ?? STARTER);
  const parsed = parseUssdMenu(source);
  return (
    <FormDialog eyebrow="USSD menu" title={menu ? `Edit ${menu.name}` : "Make a menu"} verb="Save menu" wide onClose={onClose}
      onSubmit={() => parsed.ok ? submit({ ...(menu ? { id: menu.id } : {}), name, source })
        : Promise.resolve({ error: parsed.line ? `Line ${parsed.line}: ${parsed.error}` : parsed.error, field: "source" })}>
      {menu?.status === "live" && <p className="small">This menu is live: people dialling now see your changes on their next screen.</p>}
      <div className="field"><label htmlFor="ue-n">Name (only you see it)</label>
        <input id="ue-n" name="name" className="input" maxLength={80} value={name} onChange={(e) => setName(e.target.value)} /></div>
      <div className="field"><label htmlFor="ue-s">Screens</label>
        <textarea id="ue-s" name="source" className="input num" rows={14} maxLength={USSD_SOURCE_MAX} spellCheck={false} value={source} onChange={(e) => setSource(e.target.value)}
          aria-describedby="ue-help ue-check" />
        <small className="muted" id="ue-help">Each screen starts with its name in brackets. The first screen is where a dial starts. After the text, add choices like
          “1. Prices -&gt; prices”, or “? -&gt; next” to ask the caller to type an answer. A screen with neither ends the dial.</small>
        {parsed.ok ? <small id="ue-check" aria-live="polite">Reads cleanly: {n(Object.keys(parsed.menu.screens).length)} screens.</small>
          : <small id="ue-check" className="err" role="alert">{parsed.line ? `Line ${parsed.line}: ` : ""}{parsed.error}</small>}</div>
      {parsed.ok && <TryIt key={source} menu={parsed.menu} />}
    </FormDialog>
  );
}

/** A pretend phone: walks the menu along what has been pressed, exactly as a real dial is answered. */
function TryIt({ menu }: { menu: Parameters<typeof walkUssd>[0] }) {
  const [pressed, setPressed] = useState<string[]>([]);
  const [input, setInput] = useState("");
  const step = walkUssd(menu, pressed.join("*"));
  const send = () => { if (input.trim()) { setPressed([...pressed, input.trim()]); setInput(""); } };
  return (
    <div className="field"><span className="eyebrow">Try it</span>
      <pre className="panel small" aria-live="polite" style={{ whiteSpace: "pre-wrap", margin: 0 }}>{step.text}</pre>
      {step.kind === "CON" ? <span className="row">
        <label htmlFor="ue-try" className="sr-only">Your answer</label>
        <input id="ue-try" className="input num" maxLength={160} value={input} onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); send(); } }} />
        <button type="button" className="btn ghost sm" onClick={send}>Send answer</button></span>
        : <small className="muted">The dial ends here.</small>}
      {pressed.length > 0 && <button type="button" className="btn ghost sm" onClick={() => { setPressed([]); setInput(""); }}>Dial again</button>}
    </div>
  );
}
