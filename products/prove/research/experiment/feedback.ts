/**
 * Learning feedback: what real customers said, stored against the business's model and segment (registers the
 * research.grounding consumer).
 * Split out of the research module's index.ts (review 2026-12-20, finding F-102) so a fix to one stage of an
 * experiment can't disturb the others. Other modules still reach it only through products/prove/research/index.ts.
 */
import "server-only";
import { z } from "zod";
import type { Queryable } from "@/shared/db/client";
import { registerConsumer } from "@/shared/events/consume";
import * as L from "../layer-repo";

// ---------- Learning feedback: what real customers said ----------

const GroundingSchema = z.object({
  modelType: z.string().regex(/^[a-z_]{2,40}$/),
  segment: z.string().trim().min(1).max(120),
  /** The Learning module's version for this model and segment; we keep the higher of it and our own count. */
  version: z.number().int().min(1).max(1_000_000).optional(),
  phrases: z.array(z.object({ text: z.string().trim().min(1).max(200), category: z.string().trim().min(1).max(40), share: z.number().min(0).max(1) })).max(20),
});

/** Stores what real customers said against the business's model and segment. Runs inside that business's RLS. */
export async function applyGrounding(q: Queryable, tenantId: string, payload: unknown): Promise<number | null> {
  const p = GroundingSchema.safeParse(payload);
  if (!p.success) return null;
  // Defence in depth: the Learning module cleans phrases, and we strip anything that still looks like contact details.
  const phrases = p.data.phrases.map((x) => ({ ...x, text: x.text.replace(/[^\s@]+@[^\s@]+/g, "").replace(/https?:\/\/\S+/g, "").replace(/\+?\d[\d\s().-]{6,}\d/g, "").trim() }))
    .filter((x) => x.text.length > 0);
  return L.upsertGrounding(q, tenantId, { modelType: p.data.modelType, segment: p.data.segment, phrases }, p.data.version);
}

registerConsumer({
  name: "research.grounding",
  types: ["learning.grounding_updated"],
  async handle(q, e) {
    if (!e.tenantId) return;
    await applyGrounding(q, e.tenantId, e.payload);
  },
});
