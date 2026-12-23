/**
 * Evidence and the focus group: gathering evidence, drafting personas from it, editing and approving the panel, and
 * the persona library.
 * Split out of the research module's index.ts (review 2026-12-20, finding F-102) so a fix to one stage of an
 * experiment can't disturb the others. Other modules still reach it only through products/prove/research/index.ts.
 */
import "server-only";
import { z } from "zod";
import { type Actor } from "@/platform/identity";
import { capFor, type ResearchSettings } from "@/platform/admin";
import { getTenant } from "@/platform/identity";
import type { Queryable } from "@/shared/db/client";
import { audit } from "@/shared/security/audit";
import { publish } from "@/shared/events/outbox";
import { fitNote, viewUseCase, type UseCaseView } from "../use-case";
import { placesText, THEME_LABELS, type DiscussionSummary } from "../discussions";
import { type StoredEvidence } from "../personas";
import { KIND_LABELS, type PanelPlan } from "../panel-plan";
import { LOCAL_THEME_LABELS, type LocalContext } from "../local";
import { discussionGuide, panelProblem, profileFor, stepFor, type GuideStep } from "../profiles";
import * as R from "../repo";
import * as L from "../layer-repo";
import { panelView, PERSONA_PROFILE_FIELDS, PersonaFieldsSchema, PersonaProfileSchema, type Persona, type PersonaRecord } from "../types";
import { tx, refuse, ok, type Ctx, type Result } from "../tx";
import { Meta, NO_PERSONA, mustGet, settings } from "./common";

// ---------- Evidence ----------

/** An evidence item as a business sees it (never the provider's name). */
export type EvidenceView = { ref: string; title: string; url: string | null; kind: StoredEvidence["kind"]; publishedAt: string | null; retrievedAt: string; snippet: string };

/** The evidence gathered for an experiment, with links and dates. The source's provider is never named. */
export function evidenceFor(actor: Actor, experimentId: string): Promise<Result<EvidenceView[]>> {
  return tx(actor, async (c) => {
    await mustGet(c, experimentId);
    return ok((await L.evidenceFor(c.q, c.tenantId, experimentId)).map((x) => ({ ref: x.ref, title: x.title, url: x.url, kind: x.kind, publishedAt: x.publishedAt, retrievedAt: x.retrievedAt, snippet: x.snippet })));
  });
}

// ---------- Personas and the focus group ----------

/** The proposed or approved focus group for an experiment. */
export type FocusGroupView = {
  experimentId: string; status: "proposed" | "approved"; approvedAt: Date | null;
  groups: { name: string; count: number }[];
  /** fitNote: set when the group may not be a buyer for this offer (use-case.ts fitNote). */
  personas: (Persona & { groupName: string; fitNote: string | null; voice: VoiceView | null })[];
  limits: { min: number; max: number; step: number | null; planMax: number; maxRounds: number };
  /** What we understood about the business, shown above the focus group. Null for experiments prepared before it existed. */
  useCase: UseCaseView | null;
  /** Where we listened and what we heard. Null for experiments prepared before listening existed. */
  discussion: DiscussionView | null;
  /** Who is in the room and why (panel-plan.ts). Null for experiments prepared before planning existed. */
  plan: PlanView | null;
  /** This month's local news in the business's country (local.ts). Null when none was read. */
  local: LocalView | null;
  /** The moderator guide the approver signs off with the people (profiles.ts discussionGuide). */
  guide: GuideStep[];
};
/** The planned mix as the screens show it: each group's part in the decision and why it's in the room. */
export type PlanView = { note: string | null; basisLabel: string; groups: { name: string; kind: string; kindLabel: string; why: string; count: number; suggested: boolean }[] };
/** The local news read, in business words: the country, what it keeps coming back to, and a few headlines with links. */
export type LocalView = { country: string; themes: string[]; headlines: { title: string; url: string; publishedAt: string | null }[] };

/** The planned mix as the screens show it. */
export function viewPlan(p: PanelPlan | null): PlanView | null {
  if (!p) return null;
  return { note: p.note, basisLabel: p.basis === "ai" ? "Planned by AI from your brief" : "Planned from your brief with simple rules",
    groups: p.groups.map((g) => ({ name: g.name, kind: g.kind, kindLabel: KIND_LABELS[g.kind] ?? "In the room", why: g.why, count: g.count, suggested: g.suggested })) };
}
/** The local news as the screens show it (null when there was no country or nothing was read). */
export function viewLocal(l: LocalContext | null): LocalView | null {
  if (!l?.country || !l.headlines.length) return null;
  return { country: l.country, themes: l.themes.map((t) => LOCAL_THEME_LABELS[t] ?? t), headlines: l.headlines.slice(0, 5).map((h) => ({ title: h.title, url: h.url, publishedAt: h.publishedAt })) };
}
/** The real voice a persona was written from: who they are, what they praise and criticise, and a few of their words. */
export type VoiceView = { label: string; share: number; praises: string[]; criticises: string[]; quotes: { text: string; url: string; place: string; publishedAt: string | null }[] };
/** Where we listened, in business words (never a platform or provider name). */
export type DiscussionView = {
  country: string | null; total: number; placesText: string; thin: boolean; basisLabel: string; voices: number;
  topThemes: string[]; failed: number;
};

/** The listening summary as the screens show it. */
export function viewDiscussion(d: DiscussionSummary | null): DiscussionView | null {
  if (!d) return null;
  const counts = new Map<string, number>();
  for (const v of d.voices) for (const t of v.themes) counts.set(t, (counts.get(t) ?? 0) + Math.max(1, Math.round(v.share * 100)));
  const topThemes = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([t]) => THEME_LABELS[t as keyof typeof THEME_LABELS] ?? t);
  return { country: d.country, total: d.total, placesText: placesText(d.places), thin: d.thin, voices: d.voices.length, topThemes, failed: d.failed,
    basisLabel: d.basis === "ai" ? "Read by AI" : "Basic reading (keywords only)" };
}

/** The focus group size and rounds this business's plan allows (research settings, per plan). */
export async function planCap(c: { q: Queryable; tenantId: string }, s: ResearchSettings) {
  const t = await getTenant(c.q, c.tenantId);
  return capFor(s, t?.planKey ?? null);
}

/** The proposed (or approved) focus group: who is in it, in which group, and the evidence behind each persona. */
export async function focusGroupFor(actor: Actor, experimentId: string): Promise<Result<FocusGroupView>> {
  const s = await settings();
  return tx(actor, async (c) => {
    const e = await mustGet(c, experimentId);
    const g = (await L.focusGroup(c.q, c.tenantId, e.id)) ?? refuse("This experiment doesn’t have a focus group yet. Prepare it first.");
    return ok(await viewOf(c, e, g, s));
  });
}

async function viewOf(c: Ctx, e: R.Experiment, g: L.FocusGroupRow, s: ResearchSettings): Promise<FocusGroupView> {
  const uc = await L.storedUseCase(c.q, c.tenantId, e.id);
  const heard = await L.storedDiscussion(c.q, c.tenantId, e.id);
  const { plan, local } = await L.storedPlanAndLocal(c.q, c.tenantId, e.id);
  const quotes = heard && Object.keys(heard.personaVoices).length ? await L.voiceQuotes(c.q, c.tenantId, e.id) : new Map();
  const voiceOf = (personaId: string): VoiceView | null => {
    const k = heard?.personaVoices[personaId], v = k === undefined ? undefined : heard!.voices[k];
    return v ? { label: v.label, share: v.share, praises: v.praises, criticises: v.criticises, quotes: quotes.get(k!) ?? [] } : null;
  };
  const personas: FocusGroupView["personas"] = [];
  const people = await L.personasById(c.q, c.tenantId, g.members.map((m) => m.personaId));
  for (const m of g.members) { const p = people.get(m.personaId); if (p) personas.push({ ...p, groupName: m.groupName, fitNote: fitNote(m.groupName, uc), voice: voiceOf(p.id) }); }
  const groups = new Map<string, number>();
  for (const p of personas) groups.set(p.groupName, (groups.get(p.groupName) ?? 0) + 1);
  const prof = profileFor(e.modelType), cap = await planCap(c, s);
  return {
    experimentId: e.id, status: g.status, approvedAt: g.approvedAt, groups: [...groups].map(([name, count]) => ({ name, count })), personas,
    limits: { min: prof.panel.min, max: Math.min(prof.panel.max, cap.maxPersonas), step: stepFor(e.modelType, e.inputs) > 1 ? stepFor(e.modelType, e.inputs) : null, planMax: cap.maxPersonas, maxRounds: Math.min(prof.maxRounds, cap.maxRounds) },
    useCase: viewUseCase(uc),
    discussion: viewDiscussion(heard),
    plan: viewPlan(plan),
    local: viewLocal(local),
    guide: discussionGuide(panelView(e.inputs), personas.length),
  };
}

/** The business's persona library (active personas), for reuse across experiments. */
export function listPersonas(actor: Actor): Promise<Result<Persona[]>> {
  return tx(actor, async (c) => ok(await L.activePersonas(c.q, c.tenantId)));
}

/** A focus group can only change while it waits for approval. Changing an approved group sends it back for approval. */
async function editableGroup(c: Ctx, experimentId: string) {
  const e = await mustGet(c, experimentId, true);
  if (e.status !== "awaiting_approval") refuse(e.status === "preparing" ? "The focus group is still being built." : "This focus group can’t be changed now.");
  const g = (await L.focusGroup(c.q, c.tenantId, e.id, true)) ?? refuse("This experiment doesn’t have a focus group yet. Prepare it first.");
  if (g.status === "approved") { await L.unapprove(c.q, c.tenantId, g.id); await L.saveEstimate(c.q, c.tenantId, e.id, null); }
  return { e, g };
}

// profile is overridden as optional: its default would otherwise fill in an empty profile on every edit and wipe the stored one.
const PersonaPatchSchema = PersonaFieldsSchema.omit({ segment: true }).partial().extend({ profile: PersonaProfileSchema.optional() }).strict();

/** Edits a persona in the library. Any focus group waiting for approval that includes it goes back for approval. */
export function updatePersona(actor: Actor, meta: Meta, personaId: string, patch: z.input<typeof PersonaPatchSchema>): Promise<Result<Persona>> {
  return tx(actor, async (c) => {
    if (!R.isId(personaId)) refuse(NO_PERSONA);
    const p = PersonaPatchSchema.parse(patch);
    const cur = (await L.getPersona(c.q, c.tenantId, personaId)) ?? refuse(NO_PERSONA);
    if (cur.status !== "active") refuse(NO_PERSONA);
    // A profile detail the person changes is theirs now, not a guess; and they can't mark something as a guess that wasn't.
    if (p.profile) {
      const before = cur.profile, after = p.profile;
      const changed = (k: (typeof PERSONA_PROFILE_FIELDS)[number]) => JSON.stringify(before[k]) !== JSON.stringify(after[k]);
      p.profile = { ...after, assumed: before.assumed.filter((k) => after.assumed.includes(k) && !changed(k)) };
    }
    await L.updatePersona(c.q, c.tenantId, personaId, { ...p, origin: cur.origin === "added" ? "added" : "edited" });
    for (const g of await L.groupsWithPersona(c.q, c.tenantId, personaId)) await L.unapprove(c.q, c.tenantId, g);
    await audit(c.q, { action: "research.persona_edited", targetType: "research_persona", targetId: personaId, ip: meta.ip, userAgent: meta.userAgent, metadata: { fields: Object.keys(p) } });
    return ok((await L.getPersona(c.q, c.tenantId, personaId))!, "Persona saved");
  }, "research.approve");
}

/**
 * Edits one person in an experiment's focus group, while it waits for approval: the name, role, age, place, income,
 * needs, habits and objections. The edit is saved to the business's library too (the person is marked "edited"), and a
 * group that was already approved goes back for approval, because what the engine receives has changed.
 */
export function editFocusGroupPersona(actor: Actor, meta: Meta, experimentId: string, personaId: string, patch: z.input<typeof PersonaPatchSchema>): Promise<Result<Persona>> {
  return tx(actor, async (c) => {
    if (!R.isId(personaId)) refuse(NO_PERSONA);
    const p = PersonaPatchSchema.parse(patch);
    if (!Object.keys(p).length) refuse("Change something before saving.");
    const { e, g } = await editableGroup(c, experimentId);
    if (!g.members.some((m) => m.personaId === personaId)) refuse("That persona isn’t in this focus group.");
    const cur = (await L.getPersona(c.q, c.tenantId, personaId)) ?? refuse(NO_PERSONA);
    if (cur.status !== "active") refuse(NO_PERSONA);
    // A profile detail the person changes is theirs now, not a guess; and they can't mark something as a guess that wasn't.
    if (p.profile) {
      const before = cur.profile, after = p.profile;
      const changed = (k: (typeof PERSONA_PROFILE_FIELDS)[number]) => JSON.stringify(before[k]) !== JSON.stringify(after[k]);
      p.profile = { ...after, assumed: before.assumed.filter((k) => after.assumed.includes(k) && !changed(k)) };
    }
    await L.updatePersona(c.q, c.tenantId, personaId, { ...p, origin: cur.origin === "added" ? "added" : "edited" });
    // Any other group waiting for approval that includes this person goes back for approval too.
    for (const other of await L.groupsWithPersona(c.q, c.tenantId, personaId)) await L.unapprove(c.q, c.tenantId, other);
    await audit(c.q, { action: "research.persona_edited", targetType: "research_persona", targetId: personaId, ip: meta.ip, userAgent: meta.userAgent, metadata: { fields: Object.keys(p), experimentId: e.id } });
    return ok((await L.getPersona(c.q, c.tenantId, personaId))!, "Person saved. Approve the focus group again when you’re ready.");
  }, "research.approve");
}

/**
 * Takes an approved focus group back to review so people can be edited, added or removed before the run. The cost
 * estimate is dropped (it was for the old group); nothing has run, so nothing is charged.
 */
export function reopenFocusGroup(actor: Actor, meta: Meta, experimentId: string): Promise<Result<undefined>> {
  return tx(actor, async (c) => {
    const e = await mustGet(c, experimentId, true);
    if (e.status !== "awaiting_approval") refuse(e.status === "preparing" ? "The focus group is still being built." : "This focus group can’t be changed now: the experiment has already run. Use “Run again” on the results to change who is in the room.");
    const g = (await L.focusGroup(c.q, c.tenantId, e.id, true)) ?? refuse("This experiment doesn’t have a focus group yet. Prepare it first.");
    if (g.status !== "approved") return ok(undefined, "The focus group is open for changes");
    await editableGroup(c, experimentId);
    await audit(c.q, { action: "research.focus_group_reopened", targetType: "research_experiment", targetId: e.id, ip: meta.ip, userAgent: meta.userAgent, metadata: {} });
    return ok(undefined, "The focus group is open for changes");
  }, "research.approve");
}

const AddSchema = z.union([
  z.object({ personaId: z.string().uuid(NO_PERSONA), groupName: z.string().trim().min(1).max(120).optional() }).strict(),
  z.object({ persona: PersonaFieldsSchema, groupName: z.string().trim().min(1).max(120).optional() }).strict(),
]);

/** Adds a persona to the focus group: one from the library, or a new one written by the person (saved to the library). */
export function addPersona(actor: Actor, meta: Meta, experimentId: string, input: z.input<typeof AddSchema>): Promise<Result<{ personaId: string }>> {
  return tx(actor, async (c) => {
    const p = AddSchema.parse(input);
    const { e, g } = await editableGroup(c, experimentId);
    let personaId: string, group: string;
    if ("personaId" in p) {
      const found = (await L.getPersona(c.q, c.tenantId, p.personaId)) ?? refuse(NO_PERSONA);
      if (found.status !== "active") refuse(NO_PERSONA);
      personaId = found.id; group = p.groupName ?? found.segment;
    } else {
      personaId = await L.insertPersona(c.q, c.tenantId, { ...p.persona, origin: "added", createdBy: c.userId,
        evidence: [{ title: "Added by a person on your team", url: null, publishedAt: new Date().toISOString().slice(0, 10), kind: "added_by_person" }] });
      group = p.groupName ?? p.persona.segment;
    }
    if (g.members.some((m) => m.personaId === personaId)) refuse("That persona is already in this focus group.");
    const max = Math.min(profileFor(e.modelType).panel.max, 10_000);
    if (g.members.length + 1 > max) refuse(`This research takes up to ${max} personas in the focus group.`);
    await L.addMember(c.q, c.tenantId, g.id, personaId, group);
    await audit(c.q, { action: "research.focus_group_changed", targetType: "research_experiment", targetId: e.id, ip: meta.ip, userAgent: meta.userAgent,
      metadata: { change: "added", personaId, fromLibrary: "personaId" in p } });
    return ok({ personaId }, "Persona added to the focus group");
  }, "research.approve");
}

/** Takes a persona out of the focus group (it stays in the library). */
export function removeFromFocusGroup(actor: Actor, meta: Meta, experimentId: string, personaId: string): Promise<Result<undefined>> {
  return tx(actor, async (c) => {
    if (!R.isId(personaId)) refuse(NO_PERSONA);
    const { e, g } = await editableGroup(c, experimentId);
    if (!(await L.removeMember(c.q, c.tenantId, g.id, personaId))) refuse("That persona isn’t in this focus group.");
    await audit(c.q, { action: "research.focus_group_changed", targetType: "research_experiment", targetId: e.id, ip: meta.ip, userAgent: meta.userAgent, metadata: { change: "removed", personaId } });
    return ok(undefined, "Persona removed from the focus group");
  }, "research.approve");
}

/** Moves a persona to another group of the mix (a segment, stakeholder group or market). */
export function moveToGroup(actor: Actor, meta: Meta, experimentId: string, personaId: string, groupName: string): Promise<Result<undefined>> {
  return tx(actor, async (c) => {
    if (!R.isId(personaId)) refuse(NO_PERSONA);
    const name = z.string().trim().min(1, "Name the group").max(120).parse(groupName);
    const { e, g } = await editableGroup(c, experimentId);
    if (!g.members.some((m) => m.personaId === personaId)) refuse("That persona isn’t in this focus group.");
    await L.addMember(c.q, c.tenantId, g.id, personaId, name);
    await audit(c.q, { action: "research.focus_group_changed", targetType: "research_experiment", targetId: e.id, ip: meta.ip, userAgent: meta.userAgent, metadata: { change: "moved", personaId } });
    return ok(undefined, "Persona moved");
  }, "research.approve");
}

const key = (i: number) => `P${String(i + 1).padStart(2, "0")}`;

/**
 * Approves the focus group. Its size must suit the research model and the business's plan. The personas are frozen as a
 * snapshot: that is exactly what the engine receives, whatever is edited in the library later.
 */
export async function approveFocusGroup(actor: Actor, meta: Meta, experimentId: string): Promise<Result<FocusGroupView>> {
  const s = await settings();
  return tx(actor, async (c) => {
    const e = await mustGet(c, experimentId, true);
    if (e.status !== "awaiting_approval") refuse("This focus group isn’t waiting for approval.");
    const g = (await L.focusGroup(c.q, c.tenantId, e.id, true)) ?? refuse("This experiment doesn’t have a focus group yet. Prepare it first.");
    if (g.status === "approved") refuse("This focus group is already approved.");
    const size = g.members.length;
    const problem = panelProblem(e.modelType, size, e.inputs);
    if (problem) refuse(problem);
    const cap = await planCap(c, s);
    if (size > cap.maxPersonas) refuse(`Your plan allows up to ${cap.maxPersonas} personas in a focus group. Remove some, or upgrade your plan.`);
    const evidence = await L.evidenceFor(c.q, c.tenantId, e.id);
    const personas: (PersonaRecord & { personaId: string })[] = [];
    const people = await L.personasById(c.q, c.tenantId, g.members.map((m) => m.personaId));
    for (const [i, m] of g.members.entries()) {
      const p = people.get(m.personaId)!;
      // Each persona's evidence, as refs into this run's evidence (matched by link, else by title).
      const refs = evidence.filter((x) => p.evidence.some((pe) => (pe.url && pe.url === x.url) || pe.title === x.title)).map((x) => x.ref).slice(0, 20);
      personas.push({ key: key(i), personaId: p.id, segment: m.groupName, label: p.label, role: p.role, demographics: p.demographics, income: p.income,
        needs: p.needs, habits: p.habits, objections: p.objections, profile: p.profile, evidenceRefs: refs });
    }
    const groups = spreadOf(personas.map((p) => p.segment));
    await L.approve(c.q, c.tenantId, g.id, c.userId, { groups, personas });
    await audit(c.q, { action: "research.focus_group_approved", targetType: "research_experiment", targetId: e.id, ip: meta.ip, userAgent: meta.userAgent, metadata: { personas: size, groups: groups.length } });
    await publish(c.q, { type: "research.focus_group_approved", payload: { experimentId: e.id, personas: size } });
    return ok(await viewOf(c, e, (await L.focusGroup(c.q, c.tenantId, e.id))!, s), "Focus group approved");
  }, "research.approve");
}
const spreadOf = (names: string[]) => [...names.reduce((m, n) => m.set(n, (m.get(n) ?? 0) + 1), new Map<string, number>())].map(([name, count]) => ({ name, count }));
