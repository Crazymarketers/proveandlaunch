/**
 * Hot-lead flags. Rule-based on purpose: it runs on every page load at no cost, can't be steered by text in
 * imported data, and every flag says exactly why. Uses the last 14 days of logged activity and company signals.
 */
import type { HotInput } from "@/products/launch/sales";

/** One hot lead with the exact reasons it was flagged. */
export type HotLead = { leadId: string; name: string; company: string; score: number; reasons: string[] };
/** The score from which a lead is flagged hot. */
export const HOT_THRESHOLD = 40;

const day = (d: Date) => d.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

/** Scores one lead from recent activity and company signals, with a reason for each point. */
export function scoreLead(h: HotInput, now = new Date()): HotLead {
  const reasons: string[] = [];
  let score = 0;
  const interested = h.recent.find((a) => a.outcome === "interested");
  if (interested) { score += 40; reasons.push(`Tagged Interested on ${day(interested.at)}`); }
  if (h.lead.stage === "proposal") { score += 25; reasons.push("Proposal is with them"); }
  else if (h.lead.stage === "meeting" || h.recent.some((a) => a.kind === "meeting")) { score += 20; reasons.push("Meeting booked or held"); }
  const week = h.recent.filter((a) => a.kind !== "stage" && +a.at > +now - 7 * 86400000).length;
  if (week >= 2) { score += 10; reasons.push(`${week} touches this week`); }
  if (h.signals[0]) { score += 10; reasons.push(`Signal: ${h.signals[0].text.slice(0, 80)}`); }
  if (h.lead.lastOutcome === "wrong_fit" || h.lead.lastOutcome === "not_now") { score -= 40; reasons.push(h.lead.lastOutcome === "wrong_fit" ? "Last said wrong fit" : "Last said not now"); }
  return { leadId: h.lead.id, name: h.lead.name, company: h.lead.company, score, reasons };
}

/** The hottest leads above the threshold, highest score first. */
export function hotList(input: HotInput[], max = 10): HotLead[] {
  return input.map((h) => scoreLead(h)).filter((h) => h.score >= HOT_THRESHOLD).sort((a, b) => b.score - a.score).slice(0, max);
}
