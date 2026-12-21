/**
 * Demo writer: builds answers only from the lead's own cleaned sources, with no network and no cost.
 * Used until the live writer is switched on, and in tests. Same output shape as the live adapter.
 */
import type { AssistantModel, ModelRequest } from "../model";
import type { Source } from "../context";
import { REDACTED } from "@/shared/security/prompt-guard";
import type { RawAnswer } from "../schemas";

const usable = (s: Source) => s.text && s.text !== "(no notes)" && !s.text.includes(REDACTED);
const short = (t: string, n = 140) => (t.length > n ? t.slice(0, n - 1).trimEnd() + "…" : t);
const sentences = (t: string) => t.split(REDACTED).join(`\n${REDACTED}\n`).split(/(?<=[.!?])\s+|\n+/).map((x) => x.trim()).filter(Boolean);

function brief(r: ModelRequest): RawAnswer<"brief"> {
  const { lead, sources } = r.facts;
  const rec = sources.find((s) => s.kind === "lead")!;
  const co = sources.find((s) => s.kind === "company");
  const signals = sources.filter((s) => s.kind === "signal" && usable(s));
  const acts = sources.filter((s) => s.kind === "activity" && usable(s));
  const research = [
    ...(co ? [{ text: short(co.text, 180), sources: [co.id] }] : []),
    ...signals.slice(0, 3).map((s) => ({ text: `${lead.company}: ${short(s.text)}`, sources: [s.id] })),
    ...acts.slice(0, 2).map((a) => ({ text: `${a.label}: ${short(a.text)}`, sources: [a.id] })),
  ].slice(0, 5);
  const talking = [
    ...(signals[0] ? [{ text: `Open with their news: ${short(signals[0].text, 100)}.`, sources: [signals[0].id] }] : []),
    ...(lead.lastOutcome === "Interested" ? [{ text: "They were interested last time. Confirm what they need to decide, and by when.", sources: [rec.id] }] : []),
    ...(lead.lastOutcome === "Too expensive" ? [{ text: "Price came up. Lead with the smallest plan and what it saves them.", sources: [rec.id] }] : []),
    ...(lead.lastOutcome === "Not now" ? [{ text: "They said not now. Ask what would change that, and when to check back.", sources: [rec.id] }] : []),
    ...(acts[0] ? [{ text: `Pick up from your last conversation: ${short(acts[0].text, 100)}`, sources: [acts[0].id] }] : []),
    { text: "Agree one clear next step before you hang up.", sources: [rec.id] },
  ].slice(0, 5);
  const next: Record<string, string> = {
    new: "Call and introduce yourself, using their latest news as the reason.",
    contacted: lead.lastOutcome === "Interested" ? "Book a short meeting this week." : "Follow up with one clear question.",
    meeting: "Send the proposal while the meeting is fresh.",
    proposal: "Ask for a decision date.",
  };
  return {
    research, talkingPoints: talking,
    questions: ["What would make this worth doing this quarter?", "Who else needs to agree before you decide?", "What are you using today, and what does it cost you?"],
    nextAction: { text: lead.nextStep ? `Do the next step on file: ${lead.nextStep}.` : next[lead.stage] ?? "Agree a next step.", sources: [rec.id] },
  };
}

function followUp(r: ModelRequest): RawAnswer<"follow_up"> {
  const { lead, sources } = r.facts;
  const rec = sources.find((s) => s.kind === "lead")!;
  const last = sources.find((s) => s.kind === "activity" && usable(s));
  const line = lead.lastOutcome === "Too expensive" ? "I know price matters, so I've kept the options simple and can start you on the smallest plan."
    : lead.lastOutcome === "Not now" ? "I understand the timing isn't right yet, so I'll keep this short."
    : "It was good to hear what you're working on.";
  const body = [
    `Hi ${lead.firstName || "there"},`,
    `Thanks for your time${last ? " when we spoke" : ""}. ${line}`,
    lead.nextStep ? `As agreed, the next step is: ${lead.nextStep}.` : "",
    "Would a 15-minute call this week work to go through it?",
  ].filter(Boolean).join("\n\n");
  return { subject: `Following up, ${lead.company}`, body, sources: [rec.id, ...(last ? [last.id] : [])] };
}

function summary(r: ModelRequest): RawAnswer<"summary"> {
  const notes = r.facts.sources.find((s) => s.kind === "notes")!;
  const parts = sentences(notes.text).filter((s) => !s.includes(REDACTED));
  const nextIdx = parts.findIndex((s) => /^next( step)?s?\s*[:-]/i.test(s));
  const nextStep = nextIdx >= 0 ? parts[nextIdx].replace(/^next( step)?s?\s*[:-]\s*/i, "").replace(/[.]$/, "") : "Follow up";
  const text = notes.text.toLowerCase();
  const outcome = /\b(liked|interested|keen|great|love|yes)\b/.test(text) ? "interested" : /\b(price|expensive|cost|budget)\b/.test(text) ? "too_expensive"
    : /\b(later|not now|next quarter|next year)\b/.test(text) ? "not_now" : "none";
  return { points: parts.filter((_, i) => i !== nextIdx).slice(0, 6).map((p) => ({ text: short(p, 200), sources: [notes.id] })), outcome, nextStep: nextStep.charAt(0).toUpperCase() + nextStep.slice(1) };
}

/** The demo writer. */
export const mockModel: AssistantModel = {
  engine: "demo",
  async generate(r) {
    return r.task === "brief" ? brief(r) : r.task === "follow_up" ? followUp(r) : summary(r);
  },
};
