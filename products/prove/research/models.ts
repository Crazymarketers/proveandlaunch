/**
 * The four research models as a business sees them (design: the "Research department" model cards, flow-client-05-ideas):
 * Ad, Idea, Reaction and Market, each with one plain question. Engine names never appear here. Each model has its own
 * inputs (see the wizard's Inputs step); the older general panel model (buyer_panel) has no card.
 */
import { MODEL_LABELS, type ModelType } from "./types";

/** One research model as a business sees it (no engine names). */
export type ResearchModel = {
  key: "ad" | "idea" | "reaction" | "market";
  modelType: "ad_test" | "idea_test" | "reaction" | "market";
  name: string;
  question: string;
  description: string;
  /** The design's card style: dark (Ad, Market), light (Idea), lime (Reaction). */
  cls: string;
};

/** The research models a business can pick, in the words they see. */
export const RESEARCH_MODELS: readonly ResearchModel[] = [
  { key: "ad", modelType: "ad_test", name: "Ad", question: "What should we say?", description: "Find out which ad, headline or creative will win.", cls: "model" },
  { key: "idea", modelType: "idea_test", name: "Idea", question: "What should we build?", description: "Validate and refine a product, feature or business idea.", cls: "model m-idea" },
  { key: "reaction", modelType: "reaction", name: "Reaction", question: "What happens if we act?", description: "See how people will react to your news, brand or plan.", cls: "model m-market" },
  { key: "market", modelType: "market", name: "Market", question: "Where should we grow?", description: "Compare markets, audiences and growth opportunities.", cls: "model" },
];

/** A model by its key, or null. */
export const modelByKey = (key: string | null | undefined) => RESEARCH_MODELS.find((m) => m.key === key) ?? null;
/** A model by its model type, or null. */
export const modelByType = (t: string) => RESEARCH_MODELS.find((m) => m.modelType === t) ?? null;
/** The model's business name for any research module id, falling back to the module's own label. */
export const modelName = (t: string) => modelByType(t)?.name ?? MODEL_LABELS[t as ModelType]?.name ?? t;
