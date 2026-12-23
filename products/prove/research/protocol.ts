/**
 * The run protocol's checks, the same for every engine. An engine is outside our trust boundary: what it says happened is
 * checked against what the protocol requires, and what it cites is checked against the evidence we gathered.
 */
import { PROTOCOL, TranscriptSchema, type ResearchResult, type Transcript } from "./types";

/** Which personas take part and for how many rounds. */
export type ProtocolPlan = { personaKeys: string[]; rounds: number };

/** Problems with a transcript (empty when it follows the protocol). */
export function checkTranscript(raw: unknown, plan: ProtocolPlan): { ok: true; transcript: Transcript } | { ok: false; issues: string[] } {
  const p = TranscriptSchema.safeParse(raw);
  if (!p.success) return { ok: false, issues: p.error.issues.slice(0, 5).map((i) => `transcript.${i.path.join(".")}: ${i.message}`) };
  const t = p.data;
  const issues: string[] = [];
  const order = t.stages.map((s) => s.stage);
  // Every stage, once, in protocol order.
  if (order.length !== PROTOCOL.length || PROTOCOL.some((s, i) => order[i] !== s)) issues.push(`stages must be ${PROTOCOL.join(", ")}, in that order`);
  const stage = (name: (typeof PROTOCOL)[number]) => t.stages.find((s) => s.stage === name)?.entries ?? [];
  const keys = new Set(plan.personaKeys);
  for (const s of t.stages) for (const e of s.entries) {
    if (e.speaker !== "critic" && e.speaker !== "moderator" && !keys.has(e.speaker)) { issues.push(`${s.stage}: ${e.speaker} isn't in the focus group`); break; }
  }
  // a. Independent evaluation: every persona judged alone, before any discussion.
  const alone = new Set(stage("individual_evaluation").filter((e) => keys.has(e.speaker)).map((e) => e.speaker));
  const missing = plan.personaKeys.filter((k) => !alone.has(k));
  if (missing.length) issues.push(`individual_evaluation: ${missing.length} persona(s) didn't judge alone first`);
  // b. Group discussion: the planned number of rounds, with personas speaking.
  const disc = stage("group_discussion");
  const rounds = new Set(disc.map((e) => e.round ?? 1));
  if (rounds.size < plan.rounds) issues.push(`group_discussion: ${rounds.size} round(s), ${plan.rounds} planned`);
  if (!disc.some((e) => keys.has(e.speaker))) issues.push("group_discussion: no persona spoke");
  // c. Adversarial review: a critic challenged the conclusion.
  if (!stage("adversarial_review").some((e) => e.speaker === "critic")) issues.push("adversarial_review: no critic challenge");
  // d. Interviews: at least one persona followed up.
  if (!stage("interviews").some((e) => keys.has(e.speaker))) issues.push("interviews: no persona was interviewed");
  return issues.length ? { ok: false, issues } : { ok: true, transcript: t };
}

/** Gathered evidence, by ref, as the result should show it. */
export type EvidenceRow = { ref: string; title: string; url: string | null; kind: "web" | "document" | "dataset" | "business_data"; publishedAt: string | null; retrievedAt: string };

/** The evidence reference used for simulated (not evidence-backed) findings. */
export const SIMULATION_REF = "E0";

/**
 * Every claim traces to a source or is labelled simulated opinion: citations are kept only when they name evidence we
 * gathered, each item gets its basis, and the evidence list becomes ours (engine-supplied links are never shown). The
 * simulated focus group itself is listed as E0, so opinion-only claims still point somewhere honest.
 */
export function traceClaims(r: ResearchResult, gathered: EvidenceRow[]): ResearchResult {
  const known = new Set(gathered.map((g) => g.ref));
  const used = new Set<string>();
  const trace = <T extends { evidenceIds: string[] }>(x: T): T & { basis: "evidence" | "simulated_opinion" } => {
    const ids = [...new Set(x.evidenceIds.filter((id) => known.has(id)))];
    ids.forEach((id) => used.add(id));
    return { ...x, evidenceIds: ids, basis: ids.length ? "evidence" : "simulated_opinion" };
  };
  const findings = r.findings.map((f) => { const ids = f.evidenceIds.filter((id) => known.has(id)); ids.forEach((id) => used.add(id)); return { ...f, evidenceIds: ids }; });
  const out: ResearchResult = {
    ...r,
    confidence: trace(r.confidence),
    themes: r.themes.map(trace),
    objections: r.objections.map(trace),
    recommendations: r.recommendations.map(trace),
    segments: { best: r.segments.best.map(trace), worst: r.segments.worst.map(trace) },
    findings,
    evidence: [],
  };
  // Every gathered source is listed (cited ones first), plus the simulation itself.
  const ordered = [...gathered.filter((g) => used.has(g.ref)), ...gathered.filter((g) => !used.has(g.ref))].slice(0, 59);
  out.evidence = [
    { id: SIMULATION_REF, title: "Simulated focus group (opinions, not facts)", url: null, kind: "simulation", publishedAt: null, retrievedAt: null },
    ...ordered.map((g) => ({ id: g.ref, title: g.title, url: g.url, kind: g.kind, publishedAt: g.publishedAt, retrievedAt: g.retrievedAt })),
  ];
  return out;
}
