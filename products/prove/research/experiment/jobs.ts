/**
 * Background work: moving runs along (prepare, start, check progress, store results, stop cancelled runs), retries and
 * clean-up.
 * Split out of the research module's index.ts (review 2026-12-20, finding F-102) so a fix to one stage of an
 * experiment can't disturb the others. Other modules still reach it only through products/prove/research/index.ts.
 */
import "server-only";
import { onApproved } from "@/products/launch/marketing";
import { capFor } from "@/platform/admin";
import { getTenant } from "@/platform/identity";
import { audienceFacts } from "@/products/launch/sales";
import { withSystem } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { publish } from "@/shared/events/outbox";
import { EngineNotConfigured, EngineNotFound, type EngineRef } from "../contract";
import { loadFigures, priceInUsd } from "../figures";
import { checkAgainstInputs, traceMarket, withEnteredPrice } from "../checks";
import { marketContext } from "../reaction-market";
import { engineByKey, engineFor, engineKeyFor } from "../engine";
import { gather, sourceLabel } from "../evidence";
import { understand, type UseCase } from "../use-case";
import { listen, placesText } from "../discussions";
import { MAX_EVIDENCE, type EvidenceDraft } from "../evidence";
import { PLACE_LABELS } from "@/platform/integrations";
import { personaWriter, segmentsFor, spread, withGrounding } from "../personas";
import { liveWriter } from "../persona-live";
import { planPanel, type PanelPlan } from "../panel-plan";
import { localPulse, LOCAL_THEME_LABELS, type LocalContext } from "../local";
import { profileFor, protocolFor, stepFor } from "../profiles";
import { checkTranscript, traceClaims } from "../protocol";
import { compare as compareFindings, predictionOf } from "../validation";
import * as R from "../repo";
import * as L from "../layer-repo";
import { raiseAlert } from "@/platform/admin";
import { MODEL_LABELS, panelView, PersonaFieldsSchema, isFinal, statusOrder, validateResult, type Status, type MarketInputs, type ModelType, type Persona, type RunPlan } from "../types";
import { answerChat, failChat } from "../chat";
import { FAILED, INCOMPLETE, MAX_ATTEMPTS, MAX_RUN_MS, PREP_FAILED, TOO_LONG, asPlatform, jobTenants, settings, timing } from "./common";
import { refundHeld, refundPrepareFee, tokenPrice } from "./cost";
import { sendBuyerProfileIn } from "./handoff";

// ---------- Background work ----------

/** Engine errors are logged for the platform, cleaned of anything that looks like a key, an address or a long id. */
const clean = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/[A-Za-z0-9_-]{24,}/g, "[redacted]").replace(/[^\s@]+@[^\s@]+/g, "[email]").slice(0, 300);
const log = (msg: string, f: Record<string, unknown>) => console.error(JSON.stringify({ level: "error", msg, ...f }));

/** A handler that wants another turn says after how long (the poll job checks again). */
type Again = { againMs: number } | void;

/** The state an experiment is in while each kind of job still has its work to do. In any other, that work is over. */
const UNFINISHED: Record<"prepare" | "start" | "poll", (s: Status) => boolean> = { prepare: (s) => s === "preparing", start: (s) => s === "queued", poll: (s) => !isFinal(s) };

/**
 * Fails one try of an experiment and gives its credits back. Does nothing if the experiment has moved on to another try
 * meanwhile. `gaveUpOn` is the kind of job whose tries ran out: if its work was in fact done (the worker was cut off just
 * before saying so) nothing is failed, and otherwise the engine is told to stop, because it may still be working.
 */
async function failRun({ tenantId, id, attempt }: Pick<R.Experiment, "tenantId" | "id"> & { attempt: number | null }, error: string, gaveUpOn?: "prepare" | "start" | "poll") {
  const failed = await withSystem(tenantId, async (q) => {
    const e = await R.get(q, tenantId, id, true);
    if (!e || isFinal(e.status) || (attempt !== null && e.attempt !== attempt)) return null;
    if (gaveUpOn && !UNFINISHED[gaveUpOn](e.status)) return null;
    if (e.status === "preparing") {
      await L.failPrepare(q, tenantId, id, PREP_FAILED);
      await refundPrepareFee(q, e);
      await publish(q, { type: "research.experiment_failed", payload: { experimentId: id } });
      return null;
    }
    await R.finish(q, tenantId, id, { status: "failed", error });
    await refundHeld(q, tenantId, id, "Research run failed: credits returned");
    if (gaveUpOn && e.engineKey && e.engineRef) await R.enqueue(q, tenantId, { experimentId: id, operation: "cancel", maxAttempts: 3, engine: { engineKey: e.engineKey, engineRef: e.engineRef } });
    await publish(q, { type: "research.experiment_failed", payload: { experimentId: id } });
    return e;
  });
  if (failed) await alertFailure(failed.engineKey ?? engineKeyFor(failed.modelType), failed.modelType, error);
}

/**
 * Failed runs alert the super admin: one open alert per engine per hour, however many runs fail in it. No brief,
 * audience or business name in it, only the engine, the model and the reason we showed the business.
 */
async function alertFailure(engineKey: string, modelType: ModelType, reason: string) {
  const hour = new Date().toISOString().slice(0, 13);
  try {
    await asPlatform((q) => raiseAlert(q, { kind: "research_failure", severity: "medium", ref: `research:${engineKey}:${hour}`,
      summary: `Research runs are failing on the ${engineKey} engine (${MODEL_LABELS[modelType].name}): ${reason}`, label: "Research engines" }));
  } catch (err) { log("research failure alert couldn't be raised", { engine: engineKey, error: clean(err) }); }
}

/**
 * Writes one line of the live preparation log in its own short transaction, so the screen sees it while the
 * preparation is still going. A line that can't be written never stops the preparation.
 */
async function note(e: R.Experiment, l: Parameters<typeof L.addPrepareLine>[3]): Promise<void> {
  try { await withSystem(e.tenantId, (q) => L.addPrepareLine(q, e.tenantId, e.id, l)); }
  catch (err) { log("research prepare log line couldn't be written", { experimentId: e.id, error: clean(err) }); }
}

/**
 * Listens to what people say about the business's subject (discussions.ts), logging each step. Never throws: with no
 * platform switched on, or nothing found, it says so and the people are written from the other evidence.
 */
async function hear(e: R.Experiment, useCase: Parameters<typeof listen>[1]): Promise<Awaited<ReturnType<typeof listen>> | null> {
  const where = useCase.country ?? e.audience.locations[0] ?? null;
  await note(e, { step: "listen", text: `Listening to what people say about this${where ? ` in ${where}` : ""}` });
  let heard: Awaited<ReturnType<typeof listen>>;
  try { heard = await withSystem(e.tenantId, (q) => listen(q, useCase, e.competitors, e.audience.locations, e.tenantId)); }
  catch (err) { log("research listening failed", { experimentId: e.id, error: clean(err) }); await note(e, { step: "listen", text: "We couldn’t listen to public discussion this time, so the people are written from the other evidence" }); return null; }
  const s = heard.summary;
  if (!s.total) {
    await note(e, { step: "listen", text: s.platforms ? `Very little public discussion found${s.country ? ` in ${s.country}` : ""}, so we didn’t fill the gap with other countries`
      : "No discussion sources are switched on yet, so the people are written from the other evidence" });
    return heard;
  }
  await note(e, { step: "listen", text: `Found ${s.total} ${s.total === 1 ? "conversation" : "conversations"} in ${placesText(s.places)}` });
  await note(e, { step: "listen", text: "Read what people praise and criticise" });
  await note(e, { step: "listen", text: s.voices.length ? `Found ${s.voices.length} distinct ${s.voices.length === 1 ? "voice" : "voices"}: ${s.voices.map((v) => v.label).join("; ")}` : "No clear groups of voices yet: too few posts say similar things" });
  return heard;
}

/** Each voice as an evidence item the engines can cite: who they are, how many, what they praise and criticise. */
function voiceEvidence(heard: Awaited<ReturnType<typeof listen>> | null): EvidenceDraft[] {
  if (!heard) return [];
  return heard.summary.voices.flatMap((v) => {
    const first = heard.posts[v.sample[0]];
    if (!first) return [];
    const parts = [`${Math.round(v.share * 100)}% of ${heard.summary.total} public posts in ${v.places.map((p) => PLACE_LABELS[p]).join(", ")}${heard.summary.country ? ` (${heard.summary.country})` : ""}.`,
      v.praises.length ? `They praise ${v.praises.join(", ")}.` : "", v.criticises.length ? `They criticise ${v.criticises.join(", ")}.` : "",
      v.roles.length ? `Often: ${v.roles.join("; ")}.` : "", `For example: “${first.text.slice(0, 200)}”`];
    return [{ source: "discussions", kind: "web" as const, title: `What people say: ${v.label}`.slice(0, 300), url: first.url, snippet: parts.filter(Boolean).join(" ").slice(0, 600), publishedAt: first.publishedAt }];
  });
}

/** Whether this try was stopped, or replaced by a new one. Asked before each paid step, so stopping also stops the spending. */
async function isOver(e: R.Experiment): Promise<boolean> {
  const cur = await withSystem(e.tenantId, (q) => R.get(q, e.tenantId, e.id));
  return !cur || cur.attempt !== e.attempt || cur.status !== e.status;
}

/** Gathers evidence, then refreshes and drafts personas and proposes the focus group, logging each step as it goes. */
async function prep(e: R.Experiment): Promise<Again> {
  if (e.status !== "preparing") return;
  const s = await settings();
  await withSystem(e.tenantId, (q) => L.clearPrepareLog(q, e.tenantId, e.id)); // a retry starts its log afresh
  await note(e, { step: "start", text: "Starting to build your focus group" });
  const found = await withSystem(e.tenantId, (q) => gather({ q, tenantId: e.tenantId, modelType: e.modelType, brief: e.brief, audience: e.audience, inputs: e.inputs, competitors: e.competitors },
    async (key, kept) => { if (kept !== null) await note(e, { step: "evidence", text: `Looked through ${sourceLabel(key)}: ${kept} found` }); }));
  if (found.failed.length) {
    log("research evidence source failed", { experimentId: e.id, sources: found.failed });
    const n = found.failed.length;
    await note(e, { step: "evidence", text: n === 1 ? "One source didn’t answer, so we went ahead without it" : `${n} sources didn’t answer, so we went ahead without them` });
  }
  if (await isOver(e)) return;
  // Read the business before writing anyone (outside any transaction: the reader may call the research AI model).
  await note(e, { step: "understand", text: "Understanding your business" });
  const view = panelView(e.inputs);
  const useCase = await understand({ tenantId: e.tenantId, brief: e.brief, audience: e.audience, options: view.options, evidence: found.items.map((x) => ({ title: x.title, snippet: x.snippet })) });
  await note(e, { step: "understand", text: `Understood: ${useCase.offer.length > 150 ? useCase.offer.slice(0, 149).trimEnd() + "…" : useCase.offer}` });
  if (await isOver(e)) return;
  // Listen to what real people say, in the business's own country (outside any transaction: platforms are called).
  const heard = await hear(e, useCase);
  // Read this month's local news in the business's country (outside any transaction: the data source is called).
  const local = await readLocal(e, useCase);
  const evidenceItems = [...voiceEvidence(heard), ...localEvidence(local), ...found.items].slice(0, MAX_EVIDENCE);
  // Save what was read and gather what the writers need, in one short transaction.
  const ready = await withSystem(e.tenantId, async (q) => {
    const cur = await R.get(q, e.tenantId, e.id, true);
    if (!cur || cur.status !== "preparing" || cur.attempt !== e.attempt) return null;
    await L.replaceEvidence(q, e.tenantId, e.id, evidenceItems);
    await L.setUseCase(q, e.tenantId, e.id, useCase);
    await L.replaceDiscussion(q, e.tenantId, e.id, heard?.posts ?? [], (i) => heard?.memberOf[i] ?? null, heard?.summary.country ?? null);
    const prof = profileFor(e.modelType), cap = capFor(s, (await getTenant(q, e.tenantId))?.planKey ?? null);
    let n = Math.max(prof.panel.min, Math.min(panelView(e.inputs).personaCount, cap.maxPersonas, prof.panel.max));
    const step = stepFor(e.modelType, e.inputs);
    if (step > 1) n = Math.max(step, n - (n % step));
    return { n, evidence: await L.evidenceFor(q, e.tenantId, e.id), facts: await audienceFacts(q).catch(() => null), grounding: await L.groundingFor(q, e.tenantId, e.modelType) };
  });
  if (!ready) return;
  const { n, evidence, facts, grounding } = ready;
  // Who should be in the room: typed group names are suggestions; the brief decides the rest (outside any transaction).
  const plan = await planGroups(e, useCase, local, n);
  const voices = heard?.summary.voices ?? [];
  let written = 0, made = 0;
  type Seat = { groupName: string; reuse: Persona | null; draft: Awaited<ReturnType<ReturnType<typeof personaWriter>["write"]>> | null; voice: number | null };
  const seats: Seat[] = [];
  for (const grp of plan.groups) {
    const reuse = (await withSystem(e.tenantId, (q) => L.activePersonas(q, e.tenantId, grp.name))).slice(0, grp.count);
    for (const p of reuse) {
      await note(e, { step: "personas", text: `Bringing back person ${made + 1} of ${n} from your library: ${p.label}`, done: made, total: n });
      seats.push({ groupName: grp.name, reuse: p, draft: null, voice: null }); made++;
    }
    const need = grp.count - reuse.length;
    if (need <= 0) continue;
    if (await isOver(e)) return;
    await note(e, { step: "personas", text: need === 1 ? `Writing person ${made + 1} of ${n}: ${grp.name}` : `Writing ${need} people for ${grp.name} (${made + 1}–${made + need} of ${n})`, done: made, total: n });
    const v = voices.length ? written % voices.length : null;
    const input = { tenantId: e.tenantId, brief: e.brief, audience: e.audience, inputs: panelView(e.inputs), segment: grp.name, index: reuse.length, facts, evidence,
      grounding: grounding.find((x) => x.segment.toLowerCase() === grp.name.toLowerCase())?.phrases ?? [], useCase, local, group: { kind: grp.kind, why: grp.why },
      voice: v === null ? null : { ...voices[v], quotes: voices[v].sample.map((k) => heard!.posts[k]).filter(Boolean) } };
    const w = personaWriter(liveWriter);
    const drafts = w.writeGroup ? await w.writeGroup(input, need) : await Promise.all(Array.from({ length: need }, (_, k) => w.write({ ...input, index: reuse.length + k })));
    for (const d of drafts.slice(0, need)) { seats.push({ groupName: grp.name, reuse: null, draft: d, voice: v }); made++; }
    written++;
  }
  await withSystem(e.tenantId, async (q) => {
    const cur = await R.get(q, e.tenantId, e.id, true);
    if (!cur || cur.status !== "preparing" || cur.attempt !== e.attempt) return;
    const personaVoices: Record<string, number> = {};
    const members: { personaId: string; groupName: string }[] = [];
    const refreshedBy = new Map<string, { ids: string[]; version: number }>();
    for (const st of seats) {
      const said = grounding.find((x) => x.segment.toLowerCase() === st.groupName.toLowerCase());
      if (st.reuse) {
        const p = st.reuse;
        if (said && p.groundingVersion < said.version) {
          await L.updatePersona(q, e.tenantId, p.id, { ...withGrounding(p, said.phrases), groundingVersion: said.version });
          const r = refreshedBy.get(st.groupName) ?? { ids: [], version: said.version };
          r.ids.push(p.id); refreshedBy.set(st.groupName, r);
        }
        members.push({ personaId: p.id, groupName: st.groupName });
        continue;
      }
      const d = st.draft!;
      const fields = PersonaFieldsSchema.parse({ segment: d.segment, label: d.label, role: d.role, demographics: d.demographics, income: d.income, needs: d.needs, habits: d.habits, objections: d.objections, profile: d.profile });
      const id = await L.insertPersona(q, e.tenantId, { ...fields, evidence: d.evidence, origin: "built", groundingVersion: said?.version ?? 0, createdBy: null });
      if (st.voice !== null) personaVoices[id] = st.voice;
      members.push({ personaId: id, groupName: st.groupName });
    }
    for (const [segment, r] of refreshedBy) await publish(q, { type: "research.personas_refreshed", payload: { segment, personaIds: r.ids, groundingVersion: r.version } });
    if (heard) await L.setDiscussion(q, e.tenantId, e.id, { ...heard.summary, personaVoices });
    await L.setPlanAndLocal(q, e.tenantId, e.id, plan, local);
    await L.proposeFocusGroup(q, e.tenantId, e.id, members);
    await L.setStatus(q, e.tenantId, e.id, "awaiting_approval", ["preparing"]);
    const groups = new Set(members.map((m) => m.groupName)).size;
    // Inside the transaction: the line shows only if the focus group really was saved.
    await L.addPrepareLine(q, e.tenantId, e.id, { step: "ready", text: `Focus group ready: ${members.length} simulated ${members.length === 1 ? "person" : "people"} in ${groups} ${groups === 1 ? "group" : "groups"}`, done: n, total: n });
    await publish(q, { type: "research.focus_group_proposed", payload: { experimentId: e.id, personas: members.length } });
  });
}

/**
 * Reads recent local news in the business's country (local.ts), logging each step. Never throws: with the data source
 * off or nothing found, it says so and the people are written from the other evidence.
 */
async function readLocal(e: R.Experiment, useCase: UseCase): Promise<LocalContext | null> {
  let l: Awaited<ReturnType<typeof localPulse>>;
  try { l = await withSystem(e.tenantId, (q) => localPulse(q, useCase, e.audience.locations, e.audience.industries)); }
  catch (err) { log("research local news failed", { experimentId: e.id, error: clean(err) }); return null; }
  if (!l.country) { await note(e, { step: "local", text: "We couldn’t tell which country you sell in, so we didn’t read local news. Add a location to your audience next time." }); return null; }
  await note(e, { step: "local", text: `Reading this month’s local news in ${l.country}` });
  if (!l.headlines.length) { await note(e, { step: "local", text: l.failed ? "Local news couldn’t be reached this time, so we went ahead without it" : `No recent local news found for this in ${l.country}` }); }
  else await note(e, { step: "local", text: `Read ${l.headlines.length} local ${l.headlines.length === 1 ? "story" : "stories"}${l.themes.length ? `: people there are talking about ${l.themes.map((t) => LOCAL_THEME_LABELS[t]).join(", ")}` : ""}` });
  const { failed, ...rest } = l; void failed;
  return rest;
}

/** Local headlines as evidence items the engines can cite (source "local_news", shown as "local news"). */
function localEvidence(l: LocalContext | null): EvidenceDraft[] {
  return (l?.headlines ?? []).map((h) => ({ source: "local_news", kind: "web" as const, title: `Local news in ${l!.country}: ${h.title}`.slice(0, 300), url: h.url, snippet: h.snippet, publishedAt: h.publishedAt }));
}

/**
 * Plans who sits in the room. Market focus groups stay one group per market and Reaction groups stay the stakeholder
 * groups the business named (the engines report on exactly those). Every other model treats typed names as suggestions
 * and adds the roles the brief says are missing.
 */
async function planGroups(e: R.Experiment, useCase: UseCase, local: LocalContext | null, n: number): Promise<PanelPlan> {
  const view = panelView(e.inputs);
  if (e.modelType === "market" || e.modelType === "reaction") {
    const fixed = spread(n, segmentsFor(e.audience, view)).map((g) => ({ name: g.name, kind: "suggested" as const, why: e.modelType === "market" ? "One group per market you chose." : "A stakeholder group you named.", count: g.count, suggested: true }));
    return { groups: fixed, note: null, basis: "basic" };
  }
  await note(e, { step: "plan", text: "Working out who should be in the room" });
  const plan = await planPanel({ tenantId: e.tenantId, useCase, hints: view.segments, audienceDescription: e.audience.description, n, local });
  await note(e, { step: "plan", text: `${plan.groups.length} groups: ${plan.groups.map((g) => `${g.name} (${g.count})`).join(", ")}` });
  if (plan.note) await note(e, { step: "plan", text: plan.note });
  return plan;
}

async function planFor(q: Queryable, e: R.Experiment): Promise<RunPlan> {
  const g = (await L.focusGroup(q, e.tenantId, e.id))!;
  const snap = g.snapshot!;
  const evidence = await L.evidenceFor(q, e.tenantId, e.id);
  const grounding = await L.groundingFor(q, e.tenantId, e.modelType);
  const names = new Set(snap.groups.map((x) => x.name.toLowerCase()));
  return {
    tenantId: e.tenantId, modelType: e.modelType, brief: e.brief, audience: e.audience, inputs: e.inputs,
    // The engine sees persona keys only, never our ids.
    focusGroup: { groups: snap.groups, personas: snap.personas.map((p) => { const { personaId, ...rest } = p; void personaId; return rest; }) },
    evidence: evidence.map((x) => ({ ref: x.ref, title: x.title, snippet: x.snippet, kind: x.kind, publishedAt: x.publishedAt })),
    grounding: grounding.filter((x) => names.has(x.segment.toLowerCase())).map((x) => ({ segment: x.segment, phrases: x.phrases })),
    protocol: protocolFor(panelView(e.inputs), snap.personas.length),
    limits: { maxTokens: e.estimate?.tokens ?? 0 },
  };
}

async function start(e: R.Experiment): Promise<Again> {
  if (e.status !== "queued") return; // cancelled before it started: nothing to do
  const engine = e.engineKey ? engineByKey(e.engineKey) : engineFor(e.modelType);
  let ref = e.engineRef;
  if (!ref) {
    const plan = await withSystem(e.tenantId, (q) => planFor(q, e));
    if (!plan.limits.maxTokens) throw new Error("No accepted estimate for this run");
    // Market runs take the markets' public figures with them, fetched here in the background, never in a request.
    if (e.modelType === "market") {
      const gathered = await withSystem(e.tenantId, (q) => L.evidenceFor(q, e.tenantId, e.id));
      plan.market = await marketContext(e.inputs as MarketInputs, gathered);
    }
    try { ref = await engine.createExperiment(plan); }
    catch (err) {
      // Not set up for this model: retrying won't help, and a demo result in its place would mislead. Fail it now.
      if (err instanceof EngineNotConfigured) { log("research engine is not configured", { experimentId: e.id, engine: engine.key }); return failRun(e, FAILED); }
      throw err;
    }
    // Stopped while the engine was setting it up: it never ran, but the engine may still be keeping its files.
    if (!(await withSystem(e.tenantId, (q) => R.saveEngineRef(q, e.tenantId, e.id, e.attempt, engine.key, ref!)))) return stopLater(e, engine.key, ref);
  }
  try { await engine.run({ tenantId: e.tenantId, experimentId: ref }); }
  catch (err) {
    if (err instanceof EngineNotConfigured || err instanceof EngineNotFound) { log("research engine refused the start", { experimentId: e.id, engine: engine.key }); return failRun(e, FAILED); }
    throw err;
  }
  const begun = await withSystem(e.tenantId, async (q) => {
    if (!(await R.markStarted(q, e.tenantId, e.id, e.attempt, "individual_evaluation", 0))) return false;
    await R.enqueue(q, e.tenantId, { experimentId: e.id, operation: "poll", afterMs: timing.pollMs, maxAttempts: MAX_ATTEMPTS });
    return true;
  });
  // Cancelled while the engine was starting: tell the engine to stop.
  if (!begun) await stopLater(e, engine.key, ref);
}

/** Queues telling the engine to stop one run, by the engine's own id for it. */
async function stopLater(e: R.Experiment, engineKey: string, engineRef: string): Promise<void> {
  await withSystem(e.tenantId, (q) => R.enqueue(q, e.tenantId, { experimentId: e.id, operation: "cancel", maxAttempts: 3, engine: { engineKey, engineRef } }));
}

async function complete(e: R.Experiment, engineKey: string, raw: { result: unknown; transcript: unknown }): Promise<void> {
  const v = validateResult(raw?.result);
  if (!v.ok) { log("research engine returned an invalid result", { experimentId: e.id, engine: engineKey, issues: v.issues.map(clean) }); return failRun(e, INCOMPLETE); }
  // The result must say which model produced it; anything else means it isn't this run's.
  if (v.result.runMetadata.modelType !== e.modelType) { log("research engine returned another model's result", { experimentId: e.id, engine: engineKey }); return failRun(e, INCOMPLETE); }
  // It must answer the question asked: the same markets, stakeholder groups, horizon and kind of announcement.
  const off = checkAgainstInputs(e.modelType, e.inputs, e.audience, v.result);
  if (off.length) { log("research engine answered a different question", { experimentId: e.id, engine: engineKey, issues: off }); return failRun(e, INCOMPLETE); }
  // Market: our own figures (cache only) and our own price conversion, read before the experiment is locked.
  const mk = e.modelType === "market" ? e.inputs as MarketInputs : null;
  const figures = mk ? await loadFigures(mk.markets.map((m) => m.countryCode), { cacheOnly: true }) : [];
  const yearlyUsd = mk ? await priceInUsd(mk.product.price, { cacheOnly: true }) : null;
  const failed = await withSystem(e.tenantId, async (q) => {
    const cur = await R.get(q, e.tenantId, e.id, true);
    if (!cur || isFinal(cur.status) || cur.attempt !== e.attempt) return false;
    const g = (await L.focusGroup(q, e.tenantId, e.id))!;
    const t = checkTranscript(raw?.transcript, { personaKeys: g.snapshot!.personas.map((p) => p.key), rounds: panelView(e.inputs).rounds });
    if (!t.ok) { log("research engine skipped the protocol", { experimentId: e.id, engine: engineKey, issues: t.issues.map(clean) }); return true; }
    const evidence = await L.evidenceFor(q, e.tenantId, e.id);
    const traced = traceClaims(v.result, evidence.map((x) => ({ ref: x.ref, title: x.title, url: x.url, kind: x.kind, publishedAt: x.publishedAt, retrievedAt: x.retrievedAt })));
    const result = mk ? traceMarket(withEnteredPrice(traced, mk, yearlyUsd), evidence, figures) : traced;
    await R.finish(q, e.tenantId, e.id, { status: "complete", result });
    await L.saveTranscript(q, e.tenantId, e.id, t.transcript);
    // Calibration: every prediction saved with an id, for scoring against real results later.
    const predictionId = await L.savePrediction(q, e.tenantId, e.id, predictionOf(e.modelType, result));
    await publish(q, { type: "research.prediction_recorded", payload: { experimentId: e.id, predictionId, modelType: e.modelType } });
    // Cross-model validation against the other models in the same study.
    for (const peer of await L.studyPeers(q, e.tenantId, e.id)) {
      const rows = compareFindings({ modelType: e.modelType, result }, peer);
      await L.saveValidations(q, e.tenantId, e.id, peer.id, rows);
      const conflict = rows.find((r) => r.verdict === "conflict");
      if (conflict) await publish(q, { type: "research.validation_conflict", payload: { experimentId: e.id, otherExperimentId: peer.id, dimension: conflict.dimension } });
    }
    // Credits: what the run used, never more than was held; the rest goes back.
    const price = await tokenPrice(q);
    const used = Math.ceil((result.runMetadata.tokens.total / 1000) * price.credits);
    await refundHeld(q, e.tenantId, e.id, "Research run: unused credits returned", used);
    await publish(q, { type: "research.experiment_completed", payload: { experimentId: e.id, modelType: e.modelType, confidence: result.confidence.level } });
    return false;
  });
  if (failed) await failRun(e, INCOMPLETE);
}

async function poll(e: R.Experiment): Promise<Again> {
  if (isFinal(e.status) || !e.engineKey || !e.engineRef) return;
  const engine = engineByKey(e.engineKey);
  const ref: EngineRef = { tenantId: e.tenantId, experimentId: e.engineRef };
  if (e.startedAt && Date.now() - e.startedAt.getTime() > MAX_RUN_MS) {
    await engine.cancel(ref).catch((err) => log("research engine cancel failed", { experimentId: e.id, error: clean(err) }));
    return failRun(e, TOO_LONG);
  }
  let s;
  try { s = await engine.getStatus(ref); }
  catch (err) {
    if (err instanceof EngineNotFound) { log("research engine lost the run", { experimentId: e.id, engine: engine.key }); return failRun(e, FAILED); }
    throw err;
  }
  if (s.status === "failed") {
    log("research engine reported a failed run", { experimentId: e.id, engine: engine.key, error: clean(s.error) });
    return failRun(e, FAILED);
  }
  if (s.status === "complete") return complete(e, engine.key, await engine.getResults(ref));
  const again = await withSystem(e.tenantId, async (q) => {
    const cur = await R.get(q, e.tenantId, e.id, true);
    if (!cur || isFinal(cur.status) || cur.attempt !== e.attempt) return false;
    // Never backwards: an out-of-order report can't move the stage or the percent down.
    const status = s.status !== "queued" && statusOrder(s.status) > statusOrder(cur.status) ? s.status : cur.status;
    const percent = Math.max(cur.percent, Math.min(99, Math.max(0, Math.round(s.percent))));
    if (status !== cur.status || percent !== cur.percent) await R.progress(q, e.tenantId, e.id, status, percent);
    return true;
  });
  if (again) return { againMs: timing.pollMs };
}

/** Tells the engine to stop the run the job names (jobs from before migration 0128 name none: the experiment's own). */
async function stop(e: R.Experiment, job: R.Job): Promise<Again> {
  const run = job.engine ?? (e.engineKey && e.engineRef ? { engineKey: e.engineKey, engineRef: e.engineRef } : null);
  if (run) await engineByKey(run.engineKey).cancel({ tenantId: e.tenantId, experimentId: run.engineRef });
}

const HANDLERS: Record<Exclude<R.Operation, "ask">, (e: R.Experiment, job: R.Job) => Promise<Again>> = { prepare: prep, start, poll, cancel: stop };

/**
 * Scheduled: takes due research jobs one at a time. Each runs inside its experiment's own business; engines and evidence
 * sources are called outside the experiment's lock. A job that throws is retried with back-off; when its tries are used
 * up the run (or the preparation) is failed and any held credits returned.
 */
export async function runResearchJobs(max = 10): Promise<{ done: number; failed: number }> {
  let done = 0, failed = 0;
  for (let i = 0; i < max; i++) {
    const job = await asPlatform((q) => R.claim(q, jobTenants));
    if (!job) break;
    if (await runJob(job)) done++; else failed++;
  }
  return { done, failed };
}

/** Runs one claimed job. True when it worked; a job that throws is retried with back-off, or failed on its last try. */
async function runJob(job: R.Job): Promise<boolean> {
  try {
    // Every allowed try was cut off part way (the worker stopped, so nothing was ever recorded as a failure). Without
    // this it would be taken again for ever, paying for the same AI work each time while the screen says "preparing".
    if (job.attempts > job.maxAttempts) throw new Error("cut off on every try");
    if (job.operation === "ask") {
      if (job.chatId) await answerChat(job.tenantId, job.chatId);
      await asPlatform((q) => R.jobDone(q, job.id));
      return true;
    }
    const e = await withSystem(job.tenantId, (q) => R.get(q, job.tenantId, job.experimentId));
    // Left over from a try that was stopped and started again: the new try has its own jobs. A stop job still counts.
    const leftOver = !!e && job.operation !== "cancel" && job.attempt !== null && job.attempt !== e.attempt;
    const next = e && !leftOver ? await HANDLERS[job.operation](e, job) : undefined;
    await asPlatform((q) => (next ? R.jobAgain(q, job.id, next.againMs) : R.jobDone(q, job.id)));
    return true;
  } catch (err) {
    const msg = clean(err);
    log("research job failed", { jobId: job.id, operation: job.operation, attempt: job.attempts, error: msg });
    const final = await asPlatform((q) => R.jobFailed(q, job.id, msg, timing.retryMs));
    if (final && job.operation === "ask" && job.chatId) await failChat(job.tenantId, job.chatId);
    else if (final && job.operation !== "ask" && job.operation !== "cancel") await failRun({ tenantId: job.tenantId, id: job.experimentId, attempt: job.attempt }, FAILED, job.operation);
    return false;
  }
}

/**
 * Starts an experiment's preparation now instead of at the scheduled worker's next turn. Called in the background after
 * "Build focus group" has answered (Next's after(), the Worker's waitUntil), never while the person's request waits.
 * Only takes the job if it is still waiting for that business's experiment; anything else (another business's id, a job
 * the worker already has) does nothing. Never throws: a failure is left to the job's normal retries, and a Worker cut off
 * mid-way leaves the job "running" for the scheduled worker to take again after R.STALE_RUNNING.
 */
export async function prepareNow(tenantId: string, experimentId: string): Promise<void> {
  if (!UUID_RE.test(tenantId) || !UUID_RE.test(experimentId)) return;
  try {
    const job = await asPlatform((q) => R.claimFor(q, tenantId, experimentId, "prepare"));
    if (job) await runJob(job);
  } catch (err) { log("research prepare couldn't start straight away", { experimentId, error: clean(err) }); }
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A member's buyer profile reaches sales once a marketing lead (or the owner) approves it in the approvals inbox.
// Runs inside the decision's transaction, as the person who decided.
onApproved("buyer_profile", async (q, a, decider) => {
  if (a.experimentId) await sendBuyerProfileIn(q, decider, a.experimentId);
});
