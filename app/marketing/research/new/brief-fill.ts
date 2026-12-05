import type { ResearchModel } from "@/modules/research/models";
import type { FileRef } from "./MediaFiles";
import type { Inputs } from "./ModelInputs";

/**
 * The smart brief filling the wizard (pure, for the client). `fillFromBrief` takes what the research module's
 * briefPrefill returns for the chosen model and puts it on the wizard's own fields; anything the brief doesn't know is
 * left as the person had it. `showValue` and `editValue` turn a brief field's value into plain words and back.
 */

type Prefill = {
  brief: string;
  audience: { description: string; industries: string[]; companySizes: string[]; locations: string[]; jobTitles: string[] };
  inputs: Record<string, unknown>;
};
/** The wizard's brief and audience steps. */
export type BriefForm = { brief: string; who: string; industries: string; sizes: string; locations: string; titles: string };

const strs = (x: unknown): string[] => (Array.isArray(x) ? x.filter((s): s is string => typeof s === "string") : []);
const obj = (x: unknown): Record<string, unknown> => (x && typeof x === "object" ? (x as Record<string, unknown>) : {});
const has = (x: unknown) => x !== undefined && x !== null && x !== "";

/** Puts the brief's prefill for `key` on the wizard. `files` are the brief's files the person has in this form. */
export function fillFromBrief(p: Prefill, key: ResearchModel["key"], cur: Inputs, files: FileRef[], maxPersonas: number): { form: BriefForm; inputs: Inputs } {
  const form: BriefForm = {
    brief: p.brief, who: p.audience.description, industries: p.audience.industries.join(", "), sizes: p.audience.companySizes.join(", "),
    locations: p.audience.locations.join(", "), titles: p.audience.jobTitles.join(", "),
  };
  const i = p.inputs, next: Inputs = { ...cur };
  if (typeof i.personaCount === "number") next.personas = Math.min(i.personaCount, maxPersonas);
  if (strs(i.segments).length) next.segments = strs(i.segments).join("\n");
  if (strs(i.questions).length) next.questions = strs(i.questions).join("\n");
  if (key === "ad" && (i.goal === "clicks" || i.goal === "sign_ups" || i.goal === "purchases")) next.goal = i.goal;
  if (key === "idea") {
    if (typeof i.problem === "string" && i.problem) next.problem = i.problem;
    if (i.market === "b2b" || i.market === "b2c") next.sells = i.market;
    const pr = obj(i.pricing);
    if (typeof pr.currency === "string") next.currency = pr.currency;
    if (typeof pr.proposedPrice === "number") next.price = String(pr.proposedPrice);
    if (typeof pr.model === "string") next.pricing = pr.model;
    const alts = (Array.isArray(i.alternatives) ? i.alternatives : []).map((a) => obj(a).name).filter((n): n is string => typeof n === "string");
    if (alts.length) next.alternatives = alts.join("\n");
  }
  if (key === "idea" || key === "reaction") {
    const ids = new Set(strs(i.media));
    const mine = files.filter((f) => f.assetId && ids.has(f.assetId));
    if (mine.length) next.media = [...cur.media.filter((f) => !mine.some((m) => m.assetId === f.assetId)), ...mine].slice(0, 5);
  }
  if (key === "market") {
    const pr = obj(i.product), price = obj(pr.price);
    if (has(pr.name)) next.product = String(pr.name);
    if (has(pr.category)) next.category = String(pr.category);
    if (pr.sells === "b2b" || pr.sells === "b2c") next.sells = pr.sells;
    if (typeof price.amount === "number") next.price = String(price.amount);
    if (typeof price.currency === "string") next.currency = price.currency;
    if (price.period === "one_time" || price.period === "monthly" || price.period === "yearly") next.period = price.period;
  }
  return { form, inputs: next };
}

const LISTS = new Set(["industries", "segments", "buyer_roles", "job_titles", "company_sizes", "locations", "competitors", "questions"]);
const PERIOD: Record<string, string> = { one_time: "once", monthly: "a month", yearly: "a year" };
const ENUMS: Record<string, Record<string, string>> = {
  market: { b2b: "Businesses", b2c: "Consumers" },
  goal: { clicks: "Clicks", sign_ups: "Sign-ups", purchases: "Purchases" },
  recommended_test: { ad_test: "Ad test", idea_test: "Idea test", reaction: "Reaction test", market: "Market test" },
};
/** The choices of a field picked from a list, for its edit control. */
export const choicesOf = (field: string): [string, string][] | null => (ENUMS[field] ? Object.entries(ENUMS[field]) : null);
/** Whether a field holds a list (edited as comma-separated words). */
export const isList = (field: string) => LISTS.has(field);

/** A brief value in plain words. */
export function showValue(field: string, v: unknown): string {
  if (v === null || v === undefined) return "";
  if (Array.isArray(v)) return v.join(field === "questions" ? " · " : ", ");
  if (field === "price") { const p = obj(v); return `${p.amount} ${p.currency} ${PERIOD[String(p.period)] ?? ""}`.trim(); }
  if (ENUMS[field]) return ENUMS[field][String(v)] ?? String(v);
  return String(v);
}

/** A person's typed value for a field, shaped the way the server checks it (it checks again). */
export function editValue(field: string, text: string): unknown {
  if (LISTS.has(field)) return text.split(field === "questions" ? /\n|·/ : /,|\n/).map((s) => s.trim()).filter(Boolean);
  if (field === "focus_group_size") return Number(text);
  return text.trim();
}
