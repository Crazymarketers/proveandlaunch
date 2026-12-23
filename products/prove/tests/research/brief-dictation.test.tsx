import { describe, it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("@/app/marketing/research/actions", () => ({ readBriefAction: vi.fn(), saveExperiment: vi.fn() }));

import { Dictation, DONE, LISTENING, MAX_MS, TOO_LONG, UNSUPPORTED, errorMessage, joinSpoken, recogniser, startDictation } from "@/app/marketing/research/new/Dictation";
import { fillEmpty, type BriefForm } from "@/app/marketing/research/new/brief-fill";
import { blankInputs, startingInputs } from "@/app/marketing/research/new/ModelInputs";

/**
 * "Speak your brief" and Continue filling the next steps (2026-12-11). The browser's speech recogniser is faked with
 * the Web Speech API's real event shapes: words appear live, a pause doesn't end it, Stop keeps the words to edit,
 * errors say what to do, and browsers without it get a plain message. Continue fills only what's still empty.
 */

type Res = { isFinal: boolean; length: number; [i: number]: { transcript: string } };
const result = (transcript: string, isFinal: boolean): Res => ({ isFinal, length: 1, 0: { transcript } });

/** A fake recogniser: the test says what it "hears", when it pauses, and which error happens. */
class FakeRecognition {
  static last: FakeRecognition;
  lang = ""; continuous = false; interimResults = false; maxAlternatives = 0; starts = 0; stopped = false; aborted = false;
  onresult: ((e: { resultIndex: number; results: { length: number; [i: number]: Res } }) => void) | null = null;
  onerror: ((e: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;
  results: Res[] = [];
  constructor() { FakeRecognition.last = this; }
  start() { this.starts++; this.results = []; }
  stop() { this.stopped = true; this.onend?.(); }
  abort() { this.aborted = true; this.onend?.(); }
  hear(text: string, isFinal: boolean) {
    if (this.results.length && !this.results[this.results.length - 1].isFinal) this.results.pop();
    this.results.push(result(text, isFinal));
    this.onresult?.({ resultIndex: 0, results: this.results });
  }
}

function session(before = "", clock = { t: 0 }) {
  const texts: string[] = [], states: boolean[] = [], msgs: [string | null, string][] = [];
  const s = startDictation(FakeRecognition, "en-NG", before, { text: (t) => texts.push(t), listening: (on) => states.push(on), message: (m, k) => msgs.push([m, k]) }, () => clock.t);
  return { s: s!, r: FakeRecognition.last, texts, states, msgs, clock };
}

describe("dictation", () => {
  it("listens in the language picked, shows the words live, and Stop leaves them to edit", () => {
    const d = session("We sell a bookkeeping app.");
    expect([d.r.lang, d.r.continuous, d.r.interimResults]).toEqual(["en-NG", true, true]);
    expect(d.states).toEqual([true]);
    expect(d.msgs[0]).toEqual([LISTENING, "info"]);
    d.r.hear("our customers are", false);
    expect(d.texts.at(-1)).toBe("We sell a bookkeeping app. Our customers are");
    d.r.hear("our customers are shop owners in Lagos", true);
    d.s.stop();
    expect(d.texts.at(-1)).toBe("We sell a bookkeeping app. Our customers are shop owners in Lagos");
    expect(d.states).toEqual([true, false]);
    expect(d.msgs.at(-1)).toEqual([DONE, "info"]);
  });
  it("a pause doesn't end it: it listens again and keeps what was heard, up to five minutes", () => {
    const d = session();
    d.r.hear("we run a salon", true);
    d.r.onend!(); // the browser stopped after a pause
    expect(d.r.starts).toBe(2);
    d.r.hear("in Abuja", true);
    expect(d.texts.at(-1)).toBe("We run a salon in Abuja");
    d.clock.t = MAX_MS + 1;
    d.r.onend!();
    expect(d.r.starts).toBe(2);
    expect(d.msgs.at(-1)).toEqual([TOO_LONG, "info"]);
    expect(d.states.at(-1)).toBe(false);
  });
  it("a blocked microphone says what to do and stops; silence is not an error", () => {
    const d = session();
    d.r.onerror!({ error: "no-speech" });
    expect(d.msgs).toHaveLength(1);
    d.r.onerror!({ error: "not-allowed" });
    d.r.onend!();
    expect(d.r.starts).toBe(1);
    expect(d.msgs.at(-1)).toEqual([errorMessage("not-allowed"), "error"]);
    expect(errorMessage("not-allowed")).toMatch(/Allow it for this site/);
    expect(errorMessage("network")).toMatch(/internet connection/);
  });
  it("leaving the page drops the session without a message", () => {
    const d = session();
    d.s.abort();
    expect(d.r.aborted).toBe(true);
    expect(d.msgs).toHaveLength(1);
  });
  it("joins speech to what was typed, capitalised after a full stop, and never past the box's limit", () => {
    expect(joinSpoken("", "  hello   there ")).toBe("Hello there");
    expect(joinSpoken("We sell apps.", "to clinics")).toBe("We sell apps. To clinics");
    expect(joinSpoken("We sell apps", "to clinics")).toBe("We sell apps to clinics");
    expect(joinSpoken("x".repeat(3990), "more words here")).toHaveLength(4000);
  });
  it("finds the recogniser under either name, or none (Firefox)", () => {
    expect(recogniser({ webkitSpeechRecognition: FakeRecognition })).toBe(FakeRecognition);
    expect(recogniser({ SpeechRecognition: FakeRecognition })).toBe(FakeRecognition);
    expect(recogniser({})).toBeNull();
    expect(UNSUPPORTED).toMatch(/Chrome, Edge or Safari/);
  });
  it("renders a labelled language picker (English (Nigeria) first) and a Speak button tied to the brief box", () => {
    const html = renderToStaticMarkup(<Dictation value="" onChange={() => {}} controls="f-brief" />);
    expect(html).toContain('<label for="dict-lang">Language you’ll speak</label>');
    expect(html).toMatch(/<option value="en-NG" lang="en-NG" selected="">English \(Nigeria\)<\/option>/);
    expect(html).toMatch(/<button type="button" class="btn ghost" aria-controls="f-brief" aria-describedby="dict-help">Speak your brief<\/button>/);
    expect(html).toMatch(/We only receive the words/);
  });
});

describe("Continue fills only what's still empty", () => {
  const prefill = {
    brief: "b", audience: { description: "Shop owners in Lagos", industries: ["Retail"], companySizes: ["1-10"], locations: ["Lagos", "Nigeria"], jobTitles: ["Shop owner"] },
    inputs: { goal: "sign_ups", questions: ["Which message gets more sign ups?"], segments: [] },
  };
  const blank: BriefForm = { brief: "my words", who: "", industries: "", sizes: "", locations: "", titles: "" };
  it("fills the empty audience fields and inputs still at their starting values, and says which", () => {
    const fresh = startingInputs("ad", { maxPersonas: 50, maxRounds: 3 });
    const r = fillEmpty(prefill, "ad", { ...blank, locations: "Abuja" }, fresh, fresh, 50);
    expect(r.form).toEqual({ brief: "my words", who: "Shop owners in Lagos", industries: "Retail", sizes: "1-10", locations: "Abuja", titles: "Shop owner" });
    expect(r.filled.audience).toEqual(["Audience", "Industries", "Company sizes", "Job titles"]);
    expect([r.inputs.goal, r.inputs.questions]).toEqual(["sign_ups", "Which message gets more sign ups?"]);
    expect(r.filled.inputs).toEqual(["Questions", "Goal"]);
  });
  it("never overwrites what the person already changed", () => {
    const fresh = blankInputs();
    const mine = { ...fresh, goal: "purchases" as const, questions: "My own question?" };
    const r = fillEmpty(prefill, "ad", blank, mine, fresh, 50);
    expect([r.inputs.goal, r.inputs.questions]).toEqual(["purchases", "My own question?"]);
    expect(r.filled.inputs).toEqual([]);
  });
});
