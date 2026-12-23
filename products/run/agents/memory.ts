/**
 * Tenant memory (blueprint layer 2): what an agent knows about one business, in Postgres with pgvector.
 *
 * Every record carries the tags the blueprint asks for: the business (tenant_id, enforced by row-level security), the
 * source, when it was observed, how confident we are, how sensitive it is, and when it must be deleted. Records past
 * their retention are deleted by the scheduled job. Embeddings are 1024 numbers from a model we can host ourselves;
 * they are optional, and recall falls back to newest-first when a query has none.
 *
 * All functions take the caller's transaction (withSystem/withTenant), so a business only ever reads its own memory.
 */

import { z } from "zod";
import type { Queryable } from "@/shared/db/client";
import { SYSTEM_USER_ID, withPlatform } from "@/shared/db/tenant";
import { SENSITIVITIES, type Sensitivity } from "./types";

/** The embedding size (agents.memory.embedding). */
export const EMBEDDING_DIMS = 1024;

const Record_ = z.object({
  agentId: z.string().uuid().nullable().optional(),
  kind: z.enum(["working", "business", "evidence"]),
  content: z.string().min(1).max(4000),
  source: z.string().min(1).max(100),
  observedAt: z.date().optional(),
  confidence: z.number().min(0).max(1),
  sensitivity: z.enum(SENSITIVITIES),
  /** How long to keep it, in days (1 to 10 years). Required: nothing is kept for ever by default. */
  retainDays: z.number().int().min(1).max(3650),
  embedding: z.array(z.number().finite()).length(EMBEDDING_DIMS).optional(),
}).strict();
/** One memory record as callers pass it. */
export type MemoryInput = z.input<typeof Record_>;
/** One remembered item. */
export type MemoryItem = { id: string; agentId: string | null; kind: string; content: string; source: string; observedAt: Date; confidence: number; sensitivity: Sensitivity; retainUntil: Date; distance: number | null };

const vec = (v: number[]) => `[${v.join(",")}]`;

/** Saves one tagged record for the business. Throws when a tag is missing or out of range. */
export async function remember(q: Queryable, tenantId: string, input: MemoryInput): Promise<string> {
  const r = Record_.parse(input);
  const out = await q.query<{ id: string }>(
    `insert into agents.memory(tenant_id, agent_id, kind, content, embedding, source, observed_at, confidence, sensitivity, retain_until)
     values ($1, $2, $3, $4, $5::vector, $6, coalesce($7, now()), $8, $9, now() + make_interval(days => $10)) returning id`,
    [tenantId, r.agentId ?? null, r.kind, r.content, r.embedding ? vec(r.embedding) : null, r.source, r.observedAt ?? null, r.confidence, r.sensitivity, r.retainDays]);
  return out.rows[0].id;
}

/**
 * The business's records nearest to an embedding (cosine distance), or newest first without one. Filters by agent,
 * kind and the most sensitive class the caller may see; expired records are never returned.
 */
export async function recall(q: Queryable, tenantId: string, o: { embedding?: number[]; agentId?: string; kind?: string; maxSensitivity?: Sensitivity[]; limit?: number }): Promise<MemoryItem[]> {
  const limit = Math.min(Math.max(o.limit ?? 10, 1), 50);
  if (o.embedding && o.embedding.length !== EMBEDDING_DIMS) throw new Error(`An embedding has ${EMBEDDING_DIMS} numbers`);
  const r = await q.query<{ id: string; agent_id: string | null; kind: string; content: string; source: string; observed_at: Date; confidence: string; sensitivity: Sensitivity; retain_until: Date; distance: number | null }>(
    `select id, agent_id, kind, content, source, observed_at, confidence, sensitivity, retain_until,
            case when $2::vector is null then null else embedding <=> $2::vector end distance
     from agents.memory
     where tenant_id = $1 and retain_until > now()
       and ($3::uuid is null or agent_id = $3) and ($4::text is null or kind = $4) and ($5::text[] is null or sensitivity = any($5))
       and ($2::vector is null or embedding is not null)
     order by case when $2::vector is null then null else embedding <=> $2::vector end nulls last, observed_at desc
     limit $6`,
    [tenantId, o.embedding ? vec(o.embedding) : null, o.agentId ?? null, o.kind ?? null, o.maxSensitivity ?? null, limit]);
  return r.rows.map((x) => ({ id: x.id, agentId: x.agent_id, kind: x.kind, content: x.content, source: x.source, observedAt: x.observed_at,
    confidence: Number(x.confidence), sensitivity: x.sensitivity, retainUntil: x.retain_until, distance: x.distance }));
}

/** Deletes every record past its retention, across businesses (scheduled job, as the system). Returns how many. */
export async function purgeExpiredMemory(): Promise<number> {
  return withPlatform({ userId: SYSTEM_USER_ID }, async (q) => (await q.query("delete from agents.memory where retain_until <= now()")).rowCount ?? 0);
}
