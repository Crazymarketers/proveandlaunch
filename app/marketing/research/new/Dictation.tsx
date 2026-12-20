/**
 * "Speak your brief": dictation for the research brief (2026-12-11, asked for by the business owner).
 *
 * Uses the browser's own speech-to-text (the Web Speech API), so it costs nothing on our side and no sound reaches our
 * servers: only the words land in the brief box, where the person checks and edits them before anything is sent.
 * The words appear live as they speak; Stop ends it and leaves the text to edit. The language and accent is the
 * person's choice (English (Nigeria) and others), remembered on this device, because recognition is far better when it
 * matches how they speak. Browsers without it (Firefox, some in-app browsers) get a plain message and the phone
 * keyboard's microphone as the fallback. Some browsers send the sound to their own speech service; the help says so.
 *
 * Chrome stops listening after a pause even in continuous mode, so a stop we didn't ask for restarts it, up to
 * MAX_MS in total, keeping what was already heard.
 */
"use client";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

/** Longest one dictation runs before it stops by itself (a brief is a few minutes of talking at most). */
export const MAX_MS = 5 * 60_000;
/** The brief box holds up to this many characters (NewExperiment's textarea maxLength). */
const MAX_CHARS = 4000;
const LANG_KEY = "pl.dictation.lang";

/** Languages offered, English accents first (the business's own country matters more than the US default). */
export const LANGUAGES: [string, string][] = [
  ["en-NG", "English (Nigeria)"], ["en-GB", "English (UK)"], ["en-US", "English (US)"], ["en-GH", "English (Ghana)"], ["en-KE", "English (Kenya)"],
  ["en-ZA", "English (South Africa)"], ["en-IN", "English (India)"], ["en-CA", "English (Canada)"], ["en-AU", "English (Australia)"],
  ["fr-FR", "Français"], ["es-ES", "Español"], ["pt-BR", "Português (Brasil)"], ["de-DE", "Deutsch"], ["ar-SA", "العربية"],
];

/** What we tell the person when their browser can't do it. */
export const UNSUPPORTED = "This browser can’t turn speech into text. Use Chrome, Edge or Safari, or tap the microphone on your phone’s keyboard, or type your brief.";

/** The few parts of the Web Speech API we use (not in every TypeScript DOM library, and prefixed in Chrome and Safari). */
type Alt = { transcript: string };
type SpeechResult = { isFinal: boolean; length: number; [i: number]: Alt };
type SpeechEvent = { resultIndex: number; results: { length: number; [i: number]: SpeechResult } };
type Recognition = {
  lang: string; continuous: boolean; interimResults: boolean; maxAlternatives: number;
  onresult: ((e: SpeechEvent) => void) | null; onerror: ((e: { error: string }) => void) | null; onend: (() => void) | null;
  start(): void; stop(): void; abort(): void;
};
type RecognitionCtor = new () => Recognition;

/** The language to start with: the one this person picked last time on this device, else the browser's own if offered. */
function preferredLang(): string {
  let saved: string | null = null;
  try { saved = localStorage.getItem(LANG_KEY); } catch { /* storage blocked: use the browser's language */ }
  if (saved && LANGUAGES.some(([c]) => c === saved)) return saved;
  const nav = navigator.language.toLowerCase();
  return LANGUAGES.find(([c]) => c.toLowerCase() === nav)?.[0] ?? "en-NG";
}
const noSubscribe = () => () => {};

/** The browser's speech recogniser, or null where there is none. */
export function recogniser(w: unknown = typeof window === "undefined" ? undefined : window): RecognitionCtor | null {
  const x = w as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor } | undefined;
  return x?.SpeechRecognition ?? x?.webkitSpeechRecognition ?? null;
}

/** What was there before, then what was said, with one space between and the first word capitalised. Cut to fit the box. */
export function joinSpoken(before: string, said: string): string {
  const s = said.replace(/\s+/g, " ").trim();
  if (!s) return before;
  const b = before.trimEnd();
  const spoken = !b || /[.!?]$/.test(b) ? s[0].toUpperCase() + s.slice(1) : s;
  return (b ? `${b} ${spoken}` : spoken).slice(0, MAX_CHARS);
}

/** Plain words for each thing that can go wrong (never blaming the person; each says what to do). Null: carry on quietly. */
export function errorMessage(code: string): string | null {
  switch (code) {
    case "not-allowed": case "service-not-allowed": return "We can’t use your microphone. Allow it for this site in your browser’s settings, then press Speak your brief again, or type it.";
    case "audio-capture": return "We couldn’t find a microphone. Plug one in or check your sound settings, or type your brief.";
    case "network": return "Speech to text needs an internet connection and couldn’t reach it. Check your connection and try again, or type your brief.";
    case "language-not-supported": return "This browser can’t listen in that language. Pick another one, or type your brief.";
    case "no-speech": case "aborted": return null;
    default: return "Dictation stopped unexpectedly. Press Speak your brief to carry on, or type it.";
  }
}

/** What a dictation session tells the screen. */
export type SessionEvents = { text: (whole: string) => void; listening: (on: boolean) => void; message: (m: string | null, kind: "info" | "error") => void };
/** A running dictation: Stop keeps what was heard; abort drops the session (leaving the page). */
export type Session = { stop(): void; abort(): void };

/** Status line read out to screen readers while the browser is listening. */
export const LISTENING = "Listening. Say what you sell, who to, where, and what you want to find out. Press Stop when you’re done.";
/** Status line once dictation stops, asking the person to check the words. */
export const DONE = "Done. Check the words and change anything we misheard.";
/** Status line when dictation hits its five-minute cap. */
export const TOO_LONG = "We stopped listening after five minutes. Check the words, then press Speak your brief to add more.";

/**
 * Starts listening (kept apart from the screen so it can be tested with a fake recogniser). `before` is the brief as
 * it was; every result sends the whole new brief: before + what was heard + what is being heard now (live).
 */
export function startDictation(SR: RecognitionCtor, lang: string, before: string, on: SessionEvents, now: () => number = Date.now): Session | null {
  const r = new SR();
  r.lang = lang; r.continuous = true; r.interimResults = true; r.maxAlternatives = 1;
  let base = before, heard = "", want = true, failed = false;
  const started = now();
  r.onresult = (e) => {
    let interim = "";
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const res = e.results[i];
      if (res.isFinal) heard += ` ${res[0].transcript}`; else interim += ` ${res[0].transcript}`;
    }
    on.text(joinSpoken(base, heard + interim));
  };
  r.onerror = (e) => {
    const m = errorMessage(e.error);
    if (m) { want = false; failed = true; on.message(m, "error"); }
  };
  r.onend = () => {
    // Keep what was heard; a stop we didn't ask for (a pause) carries on, until Stop or MAX_MS.
    base = joinSpoken(base, heard); heard = "";
    on.text(base);
    if (want && now() - started < MAX_MS) { try { r.start(); return; } catch { /* fall through and stop */ } }
    if (!failed) on.message(want ? TOO_LONG : DONE, "info");
    want = false; on.listening(false);
  };
  try { r.start(); } catch { on.message(errorMessage("")!, "error"); return null; }
  on.listening(true); on.message(LISTENING, "info");
  return { stop() { want = false; r.stop(); }, abort() { want = false; r.onend = null; r.abort(); } };
}

/** The dictation controls under the brief box: language, Speak / Stop, and what is happening. */
export function Dictation({ value, onChange, onListening, controls }: {
  /** The brief as it is now. */
  value: string;
  /** Called with the whole new brief as the words come in. */
  onChange: (v: string) => void;
  /** Tells the wizard while listening (so Continue waits for Stop and the box isn't typed over). */
  onListening?: (on: boolean) => void;
  /** The brief box's id, for aria-controls. */
  controls: string;
}) {
  // Read from the browser after hydration (the server can't know): null on the server and first paint.
  const supported = useSyncExternalStore(noSubscribe, () => !!recogniser(), () => null);
  const startLang = useSyncExternalStore(noSubscribe, preferredLang, () => "en-NG");
  const [picked, setPicked] = useState<string | null>(null);
  const lang = picked ?? startLang;
  const [listening, setListening] = useState(false);
  const [msg, setMsg] = useState<{ text: string; kind: "info" | "error" } | null>(null);
  const session = useRef<Session | null>(null);

  // Leaving the page (or the brief step) stops listening.
  useEffect(() => () => session.current?.abort(), []);

  function start() {
    setMsg(null);
    const SR = recogniser();
    if (!SR) { setMsg({ text: UNSUPPORTED, kind: "error" }); return; }
    session.current = startDictation(SR, lang, value, {
      text: onChange,
      listening: (on) => { setListening(on); onListening?.(on); if (!on) session.current = null; },
      message: (text, kind) => setMsg(text ? { text, kind } : null),
    });
  }
  function stop() { session.current?.stop(); }
  function pickLang(l: string) { setPicked(l); try { localStorage.setItem(LANG_KEY, l); } catch { /* not remembered: fine */ } }

  return (
    <div className="stack s8">
      <div className="row" style={{ alignItems: "flex-end", flexWrap: "wrap" }}>
        <div className="field" style={{ minWidth: 180 }}>
          <label htmlFor="dict-lang">Language you’ll speak</label>
          <select id="dict-lang" className="input" value={lang} disabled={listening} onChange={(e) => pickLang(e.target.value)}>
            {LANGUAGES.map(([c, l]) => <option key={c} value={c} lang={c}>{l}</option>)}
          </select>
        </div>
        {listening
          ? <button type="button" className="btn lime" onClick={stop} aria-controls={controls}>Stop</button>
          : <button type="button" className="btn ghost" onClick={start} aria-controls={controls} aria-describedby="dict-help">Speak your brief</button>}
      </div>
      <span className="help" id="dict-help">{supported === false ? UNSUPPORTED
        : "Your browser turns your speech into text as you talk (some browsers use their own online speech service for this). We only receive the words, after you check them."}</span>
      {msg && (msg.kind === "error" ? <p className="ferr" role="alert">{msg.text}</p> : <p className="small" role="status">{msg.text}</p>)}
    </div>
  );
}
