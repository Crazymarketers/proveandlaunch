/**
 * Voice SMS list (client; BetaSMS spec phase 5a): the sends, the saved voice messages, and the dialogs to make a send,
 * save a read-out message or upload a recording. The server checks sms.send, the limits, consent, opt-outs and the
 * file itself; this file only gathers the input.
 */
"use client";
import Link from "next/link";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { useRun } from "@/components/console/useRun";
import { FormDialog, runForm, type FormError } from "@/components/console/FormDialog";
import type { VoiceClip, VoicePrice, VoiceSend } from "@/products/messaging/messaging";
import { VOICE_LANGUAGE_WORDS, VOICE_STATE, spokenWordsEstimate } from "./words";
import { createVoiceSend, deleteVoiceClip, saveVoiceText, uploadVoiceFile } from "../actions";
import { toPhoneWav } from "./convert";

const n = (x: number) => x.toLocaleString("en-GB");
const cr = (ucr: number) => (ucr / 1_000_000).toLocaleString("en-GB", { maximumFractionDigits: 4 });
const mins = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
const MAX_FILE = 1_048_576;
/** Longest recording, the same as the server's VOICE_MAX_SECONDS. */
const MAX_SECONDS = 120;

/** Renders the page body. */
export function VoiceView({ clips, sends, prices }: { clips: VoiceClip[]; sends: VoiceSend[]; prices: VoicePrice[] }) {
  const { run } = useRun();
  const router = useRouter();
  const [dialog, setDialog] = useState<"send" | "text" | "file" | null>(null);
  const [removing, setRemoving] = useState<VoiceClip | null>(null);
  const newSend = () => setDialog(clips.length ? "send" : "text");
  return (
    <div className="stack s28">
      <div className="ph"><div className="ph-l"><span className="eyebrow">SMS</span><h1 className="display d-m">Voice SMS</h1>
        <p className="lede">Phone your list with a recorded message, or one read out for you. You pay per 30 seconds when the send starts; see who answered after.</p></div>
        <div className="ph-r"><button type="button" className="btn lime" onClick={newSend}>Make a voice send</button></div></div>

      <section className="panel" aria-labelledby="vs-h"><div className="panel-h"><h2 className="h2" id="vs-h">Voice sends</h2></div>
        {sends.length ? <div className="list">{sends.map((s) => { const [w, tone] = VOICE_STATE[s.status]; return (
          <div className="li" key={s.id}><span className="grow">
            <Link href={`/sms/voice/${s.id}`} className="small"><b>{s.name}</b></Link>
            <small>{s.clipName} · {n(s.recipients)} number{s.recipients === 1 ? "" : "s"}{s.status !== "draft" ? ` · ${n(s.counts.answered)} answered` : ""}{s.chargedCredits ? ` · ${n(s.chargedCredits)} credits` : ""}</small></span>
            <span className={"tag " + tone}>{w}</span></div>); })}</div>
          : <div className="empty pad"><h3 className="h3">No voice sends yet</h3>
            <span className="small">{clips.length ? "Choose a saved message, add your numbers and check the cost before anything is charged." : "Save a voice message first: type what should be read out, or upload a recording."}</span>
            <button type="button" className="btn ghost" onClick={newSend}>{clips.length ? "Make a voice send" : "Save a voice message"}</button></div>}
      </section>

      <section className="panel" aria-labelledby="vc-h"><div className="panel-h"><h2 className="h2" id="vc-h">Saved voice messages</h2>
        <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
          <button type="button" className="btn ghost sm" onClick={() => setDialog("text")}>Type a message</button>
          <button type="button" className="btn ghost sm" onClick={() => setDialog("file")}>Upload a recording</button></div></div>
        {clips.length ? <div className="list">{clips.map((c) => (
          <div className="li" key={c.id}><span className="grow"><b className="small">{c.name}</b>
            <small>{c.kind === "tts" ? `Read out in ${VOICE_LANGUAGE_WORDS[c.language]}, ${c.voice} voice` : "Recording"} · about {mins(c.seconds)}{c.text ? ` · “${c.text.length > 80 ? c.text.slice(0, 80) + "…" : c.text}”` : ""}</small></span>
            <button type="button" className="btn ghost sm" onClick={() => setRemoving(c)} aria-label={`Delete ${c.name}`}>Delete</button></div>))}</div>
          : <p className="small muted pad">Nothing saved yet. A message plays for up to two minutes.</p>}
      </section>

      <p className="small muted">{prices.length ? <>Price per 30 seconds: {prices.map((p) => `${p.label} ${cr(p.priceUcrPer30s)} credits`).join(" · ")}. </> : <>Voice prices aren’t set yet, so a send can’t start. Ask us under Support. </>}
        Calls go out between 08:00 and 20:00, only to people who agreed to hear from you and aren’t on the opt-out list. A call is charged whether or not it’s answered.</p>

      {dialog === "send" && <SendDialog clips={clips} onClose={() => setDialog(null)}
        submit={(v) => runForm(run, createVoiceSend(v).then((r) => { if (r.ok) router.push(`/sms/voice/${r.data.id}`); return r; }), () => setDialog(null))} />}
      {dialog === "text" && <TextDialog onClose={() => setDialog(null)} submit={(v) => runForm(run, saveVoiceText(v), () => setDialog(null))} />}
      {dialog === "file" && <FileDialog onClose={() => setDialog(null)} submit={(fd) => runForm(run, uploadVoiceFile(fd), () => setDialog(null))} />}
      {removing && <FormDialog eyebrow="Voice SMS" title={`Delete “${removing.name}”?`} verb="Delete message" danger onClose={() => setRemoving(null)}
        onSubmit={() => runForm(run, deleteVoiceClip({ id: removing.id }), () => setRemoving(null))}>
        <p className="small">Sends that used it keep their results. Drafts that use it can’t start.</p>
      </FormDialog>}
    </div>
  );
}

function SendDialog({ clips, onClose, submit }: { clips: VoiceClip[]; onClose: () => void;
  submit: (v: { name: string; clipId: string; numbers: string[]; consent: boolean }) => Promise<FormError> }) {
  const [name, setName] = useState("");
  const [clipId, setClipId] = useState(clips[0]?.id ?? "");
  const [numbers, setNumbers] = useState("");
  const [consent, setConsent] = useState(false);
  const list = numbers.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
  return (
    <FormDialog eyebrow="Voice SMS" title="Make a voice send" verb="Check the cost" onClose={onClose}
      onSubmit={() => {
        if (!consent) return Promise.resolve({ error: "Confirm these people agreed to hear from you.", field: "consent" });
        return submit({ name: name.trim(), clipId, numbers: list, consent: true });
      }}>
      <div className="field"><label htmlFor="vn-n">Name</label>
        <input id="vn-n" name="name" className="input" maxLength={80} value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        <small className="muted">Only your team sees it. For example: Friday sale reminder.</small></div>
      <div className="field"><label htmlFor="vn-c">Voice message</label>
        <select id="vn-c" name="clipId" className="select" value={clipId} onChange={(e) => setClipId(e.target.value)}>
          {clips.map((c) => <option key={c.id} value={c.id}>{c.name} ({mins(c.seconds)})</option>)}</select></div>
      <div className="field"><label htmlFor="vn-m">Numbers</label>
        <textarea id="vn-m" name="numbers" className="input num" rows={6} value={numbers} onChange={(e) => setNumbers(e.target.value)} />
        <small className="muted">One per line, or separated by commas. {list.length ? `${n(list.length)} entered. ` : ""}Up to 50,000. Repeats and opted-out people are left out for you.</small></div>
      <label className="check small"><input type="checkbox" name="consent" checked={consent} onChange={(e) => setConsent(e.target.checked)} /> These people agreed to hear from my business by phone.</label>
      <small className="muted">Nothing is charged yet. Next you see the cost, then start.</small>
    </FormDialog>
  );
}

function TextDialog({ onClose, submit }: { onClose: () => void; submit: (v: { name: string; text: string; language: string; voice: string }) => Promise<FormError> }) {
  const [name, setName] = useState("");
  const [text, setText] = useState("");
  const [language, setLanguage] = useState("en");
  const [voice, setVoice] = useState("female");
  // Roughly 2.5 spoken words a second, the same estimate the server prices with (ttsSeconds).
  const words = spokenWordsEstimate(text);
  return (
    <FormDialog eyebrow="Voice SMS" title="Type a message to read out" verb="Save message" onClose={onClose}
      onSubmit={() => submit({ name: name.trim(), text: text.trim(), language, voice })}>
      <div className="field"><label htmlFor="vt-n">Name</label>
        <input id="vt-n" name="name" className="input" maxLength={80} value={name} onChange={(e) => setName(e.target.value)} autoFocus /></div>
      <div className="field"><label htmlFor="vt-t">What the voice says</label>
        <textarea id="vt-t" name="text" className="input" rows={5} maxLength={600} value={text} onChange={(e) => setText(e.target.value)} />
        <small className="muted">{words ? `About ${mins(Math.max(2, Math.ceil(words / 2.5) + 1))} long. ` : ""}Say who you are first, and how to stop: people can’t reply to a voice call.</small></div>
      <div className="field"><label htmlFor="vt-l">Language</label>
        <select id="vt-l" name="language" className="select" value={language} onChange={(e) => setLanguage(e.target.value)}>
          {Object.entries(VOICE_LANGUAGE_WORDS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
      <fieldset className="stack s4" style={{ border: 0, padding: 0, margin: 0 }}><legend className="flabel">Voice</legend>
        <label className="check small"><input type="radio" name="voice" value="female" checked={voice === "female"} onChange={() => setVoice("female")} /> Female</label>
        <label className="check small"><input type="radio" name="voice" value="male" checked={voice === "male"} onChange={() => setVoice("male")} /> Male</label>
      </fieldset>
    </FormDialog>
  );
}

function FileDialog({ onClose, submit }: { onClose: () => void; submit: (fd: FormData) => Promise<FormError> }) {
  const [name, setName] = useState("");
  const [file, setFile] = useState<File | null>(null);
  return (
    <FormDialog eyebrow="Voice SMS" title="Upload a recording" verb="Upload recording" onClose={onClose}
      onSubmit={async () => {
        if (!file) return { error: "Choose a recording.", field: "file" };
        // Any format the browser can play becomes phone-quality WAV here, before upload (owner, 22 Dec 2026).
        const c = await toPhoneWav(file);
        // A browser that can't decode an MP3 still sends the MP3 itself; the server takes MP3 as it is.
        const upload = c.ok ? c.file : /\.mp3$/i.test(file.name) || file.type === "audio/mpeg" ? file : null;
        if (!upload) return { error: c.ok ? "Choose a recording." : c.error, field: "file" };
        if (c.ok && c.seconds > MAX_SECONDS) return { error: "That recording plays for over two minutes. Shorten it.", field: "file" };
        if (upload.size > MAX_FILE) return { error: "That recording is too long to store. Keep it under two minutes.", field: "file" };
        const fd = new FormData(); fd.set("name", name.trim()); fd.set("file", upload);
        return submit(fd);
      }}>
      <div className="field"><label htmlFor="vf-n">Name</label>
        <input id="vf-n" name="name" className="input" maxLength={80} value={name} onChange={(e) => setName(e.target.value)} autoFocus /></div>
      <div className="field"><label htmlFor="vf-f">Recording (MP3, WAV, M4A, OGG or another audio file, up to two minutes)</label>
        <input id="vf-f" name="file" type="file" className="input" accept="audio/*,.mp3,.wav,.m4a,.aac,.ogg,.opus,.flac,.webm" onChange={(e) => setFile(e.target.files?.[0] ?? null)} /></div>
      <small className="muted">We turn it into phone-quality sound (WAV) before uploading, which also makes it smaller. It is encrypted before it is stored.</small>
    </FormDialog>
  );
}
