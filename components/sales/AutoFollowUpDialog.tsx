"use client";
/**
 * Design: the shared "AI auto follow-up" dialog (Autopilot, Meetings, Sales Floor, lead pages).
 * With a lead it starts an automatic follow-up on that lead: each message is drafted by AI into the Autopilot approval
 * queue and a person approves it before it sends (auto-send is off). Without a lead it shows the company presets, and the
 * owner can save the current settings as a team preset and set the most follow-ups allowed per contact.
 * The server checks everything again; this component only collects the choices.
 */

import { useState } from "react";
import { Modal } from "./Modal";
import { useRun } from "@/components/console/useRun";
import { saveGuardrails, saveTeamPreset, startAutoFollowUp } from "@/app/sales/autopilot/actions";

/** A preset as the server sends it. */
export type AfuPreset = { key: string; label: string; touches: number; gap: number; tone: string; channel: string; length: string; steps: string[]; team?: boolean };
/** What the dialog needs from the page. */
export type AfuProps = {
  open: boolean; onClose: () => void;
  lead?: { id: string; name: string; company: string } | null;
  presets: AfuPreset[]; maxTouches: number; canManage: boolean; running: number; me: string;
};

const TONES = ["Friendly", "Professional", "Direct", "Consultative", "Casual"];
const CHANNELS = ["Email only", "Email + call tasks", "Email + SMS", "Email + LinkedIn"];
const LENGTHS = ["Short", "Medium"];
const OPEN: Record<string, string> = { Friendly: "Hi {f}, hope your week is going well!", Professional: "Hello {f},", Direct: "{f}, quick one.", Consultative: "Hi {f}, I’ve been thinking about what you said on our call.", Casual: "Hey {f}!" };
const BODY: Record<string, string> = {
  Short: "Following up on {co}: happy to send the short version of how teams like yours handle this. Worth a look?",
  Medium: "Following up on {co}. Teams with a similar setup told us their biggest win came in the first few weeks. I put together a short summary of how they did it. Would it help if I sent it over, or is a 15-minute call easier?",
};
type Form = { p: string; label: string; n: number; gap: number; tone: string; ch: string; len: string; steps: string[]; name: string };
const formOf = (p: AfuPreset, max: number): Form => ({ p: p.key, label: p.label, n: Math.min(p.touches, max), gap: p.gap, tone: p.tone, ch: p.channel, len: p.length, steps: p.steps, name: "" });

/** The dialog. Opening it again starts from the first preset. */
export function AutoFollowUpDialog({ open, onClose, lead, presets, maxTouches, canManage, running, me }: AfuProps) {
  const { run, pending } = useRun();
  const [f, setF] = useState<Form>(() => formOf(presets[0], maxTouches));
  const [lockMax, setLockMax] = useState(maxTouches);
  const [err, setErr] = useState("");
  const [was, setWas] = useState(open);
  if (open !== was) { setWas(open); if (open) { setF(formOf(presets[0], maxTouches)); setLockMax(maxTouches); setErr(""); } }
  const manage = !lead;
  const set = (p: Partial<Form>) => { setErr(""); setF({ ...f, ...p }); };
  const first = (lead?.name ?? "there").split(" ")[0];
  const co = lead?.company || "your team";
  const sched = Array.from({ length: f.n }, (_, i) => {
    let ch = "Email";
    if (f.ch === "Email + call tasks" && i % 2 === 1) ch = "Call task";
    if (f.ch === "Email + LinkedIn" && i === 1) ch = "LinkedIn";
    if (f.ch === "Email + SMS" && i % 2 === 1) ch = "SMS";
    return { d: `Day ${i * f.gap}`, ch, t: `${f.steps[i] ?? "Check-in"} · in your send window` };
  });
  const preview = `Subject: Re: ${co}\n\n${OPEN[f.tone].replace("{f}", first)}\n\n${BODY[f.len].replace("{co}", co)}\n\n${f.tone === "Casual" ? "Cheers," : "Best,"}\n${me.split(" ")[0]}\n\n— Unsubscribe in one click`;
  const chips = (list: string[], key: "tone" | "ch" | "len") => list.map((x) => (
    <button key={x} type="button" className={"chip" + (f[key] === x ? " on" : "")} aria-pressed={f[key] === x} onClick={() => set({ [key]: x } as Partial<Form>)}>{x}</button>
  ));
  const opts = [
    { l: "Approve each message before it sends", d: "Required: auto-send is off, so a person approves every email and text" },
    { l: "Personalize from calls, replies and signals", d: "Uses the last call notes, the last reply and the lead’s signals" },
    { l: "Stops on reply, meeting booked or opt-out", d: "Always on. Opt-outs go straight to the suppression list" },
  ];

  async function start() {
    if (manage) { onClose(); return; }
    const e = await run(startAutoFollowUp({ leadId: lead!.id, preset: f.p, label: f.label, touches: f.n, gap: f.gap, tone: f.tone, channel: f.ch, length: f.len }), { onOk: () => onClose() });
    if (e) setErr(e);
  }
  async function savePreset() {
    const nm = f.name.trim();
    if (!nm) { setErr("Name the preset first."); return; }
    const e = await run(saveTeamPreset({ label: nm, touches: f.n, gap: f.gap, tone: f.tone, channel: f.ch, length: f.len, steps: f.steps }), { onOk: () => set({ name: "" }) });
    if (e) setErr(e);
  }
  async function saveMax(v: number) {
    setLockMax(v);
    const e = await run(saveGuardrails({ limits: { touch: v } }));
    if (e) setErr(e);
  }

  return (
    <Modal open={open} onClose={onClose} width={820}
      eyebrow={manage ? (canManage ? "Company presets · used by every rep" : "Presets set by your admin") : `AI auto follow-up · ${lead!.name}`}
      title={manage ? "AI auto follow-up presets" : "Follow up automatically until they reply"}
      foot={<span className="tiny muted">{running} auto follow-up{running === 1 ? "" : "s"} running{canManage ? " across the team" : ""}</span>}
      actions={<><button type="button" className="btn ghost" onClick={onClose}>Cancel</button><button type="button" className="btn" onClick={start} disabled={pending} aria-busy={pending}>{manage ? "Done" : "Start auto follow-up"}</button></>}>
      <div className="field"><span className="flabel">Preset template</span>
        <div className="g2" style={{ gap: 8, gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))" }}>
          {presets.map((p) => (
            <button key={p.key} type="button" className={"selcard" + (f.p === p.key ? " on" : "")} aria-pressed={f.p === p.key} onClick={() => { setErr(""); setF(formOf(p, maxTouches)); }}>
              <b className="small">{p.label}</b><span className="tiny muted">{p.touches} touches · every {p.gap}d · {p.tone}{p.team ? " · team" : ""}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="g2" style={{ gap: 12 }}>
        <div className="field"><label htmlFor="afn">How many follow-ups</label>
          <input id="afn" className="input num" type="number" min={1} max={maxTouches} value={f.n} onChange={(e) => set({ n: Math.max(1, Math.min(maxTouches, +e.target.value || 1)) })} />
          <span className="help">Company limit: {maxTouches} touches</span></div>
        <div className="field"><label htmlFor="afg">Days between follow-ups</label>
          <input id="afg" className="input num" type="number" min={1} max={60} value={f.gap} onChange={(e) => set({ gap: Math.max(1, Math.min(60, +e.target.value || 1)) })} />
          <span className="help">Day 0 is today</span></div>
      </div>
      <div className="field"><span className="flabel">Tone</span><div className="row" style={{ gap: 6, flexWrap: "wrap" }}>{chips(TONES, "tone")}</div></div>
      <div className="g2" style={{ gap: 12 }}>
        <div className="field"><span className="flabel">Channels</span><div className="row" style={{ gap: 6, flexWrap: "wrap" }}>{chips(CHANNELS, "ch")}</div></div>
        <div className="field"><span className="flabel">Email length</span><div className="row" style={{ gap: 6, flexWrap: "wrap" }}>{chips(LENGTHS, "len")}</div></div>
      </div>
      <div className="panel list">
        {opts.map((x) => <div className="li" key={x.l}><span className="grow"><b className="small">{x.l}</b><small>{x.d}</small></span><span className="tag ink">Always on</span></div>)}
      </div>
      <div className="g2" style={{ gap: 12 }}>
        <div className="panel pad stack s4"><span className="eyebrow">Schedule</span>{sched.map((x, i) => <span className="small" key={i}><b className="num">{x.d}</b> · {x.ch} · {x.t}</span>)}</div>
        <div className="panel pad stack s4"><span className="eyebrow">First message preview (sample)</span><div className="code" style={{ whiteSpace: "pre-wrap", fontSize: 12 }}>{preview}</div>
          <span className="tiny muted">The real message is written by AI from the lead’s notes when each touch is due.</span></div>
      </div>
      {canManage && (
        <div className="panel pad stack s8" style={{ background: "#F6F8EE" }}><span className="eyebrow">Company rules · owner</span>
          <div className="field"><label htmlFor="afm">Most follow-ups allowed per contact</label>
            <input id="afm" className="input num" type="number" min={1} max={10} value={lockMax} onChange={(e) => setLockMax(Math.max(1, Math.min(10, +e.target.value || 1)))} onBlur={() => lockMax !== maxTouches && saveMax(lockMax)} style={{ maxWidth: 120 }} /></div>
          <div className="row between"><span className="stack s4"><b className="small">Reps must approve each message</b><span className="tiny muted">Always on while auto-send is off</span></span><span className="tag ink">Always on</span></div>
          <div className="row" style={{ gap: 8 }}>
            <input className="input" placeholder="Name this setup, e.g. Dental demo follow-up" value={f.name} maxLength={60} onChange={(e) => set({ name: e.target.value })} aria-label="Preset name" />
            <button type="button" className="btn ghost" onClick={savePreset} disabled={pending}>Save as team preset</button>
          </div>
        </div>
      )}
      {err && <p className="ferr" role="alert">{err}</p>}
    </Modal>
  );
}
