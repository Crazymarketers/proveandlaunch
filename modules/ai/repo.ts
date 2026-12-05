import type { Queryable } from "@/shared/db/client";

/** The ai module's own table. Every query runs inside the caller's business transaction (RLS). */
export type Kind = "brief" | "follow_up" | "summary" | "call_summary";
/** Where a suggestion is: being written, ready, a draft waiting for the rep, approved or rejected. */
export type Status = "pending" | "ready" | "draft" | "approved" | "rejected";
/** A source an answer cited, by id and label. */
export type SourceRef = { id: string; label: string; kind: string };
/** A stored suggestion. */
export type Row = { id: string; leadId: string; userId: string; kind: Kind; status: Status; content: Record<string, unknown>; sources: SourceRef[];
  flags: { id: string; label: string }[]; engine: "demo" | "live"; credits: number; createdAt: Date; decidedAt: Date | null; callId: string | null };

type Db = { id: string; lead_id: string; user_id: string; kind: Kind; status: Status; content: Record<string, unknown>; sources: SourceRef[]; flags: { id: string; label: string }[];
  engine: "demo" | "live"; credits: number; created_at: Date; decided_at: Date | null; call_id: string | null };
const toRow = (r: Db): Row => ({ id: r.id, leadId: r.lead_id, userId: r.user_id, kind: r.kind, status: r.status, content: r.content, sources: r.sources, flags: r.flags,
  engine: r.engine, credits: r.credits, createdAt: r.created_at, decidedAt: r.decided_at, callId: r.call_id });

/** Stores a new suggestion and returns it. */
export async function insert(q: Queryable, tenantId: string, s: { leadId: string; userId: string; kind: Kind; status: Status; content: unknown; sources: SourceRef[]; flags: unknown; engine: string; credits: number }): Promise<Row> {
  const r = await q.query<Db>(`insert into ai.suggestions(tenant_id, lead_id, user_id, kind, status, content, sources, flags, engine, credits)
    values ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb,$9,$10) returning *`,
    [tenantId, s.leadId, s.userId, s.kind, s.status, JSON.stringify(s.content), JSON.stringify(s.sources), JSON.stringify(s.flags), s.engine, s.credits]);
  return toRow(r.rows[0]);
}

/** One suggestion in the business, or null. */
export async function get(q: Queryable, tenantId: string, id: string): Promise<Row | null> {
  const r = await q.query<Db>("select * from ai.suggestions where tenant_id = $1 and id = $2", [tenantId, id]);
  return r.rows[0] ? toRow(r.rows[0]) : null;
}

/** Moves a draft on; only from draft, so two approvals can't both win. */
export async function decide(q: Queryable, tenantId: string, id: string, status: "approved" | "rejected", by: string, content?: unknown): Promise<boolean> {
  const r = await q.query(`update ai.suggestions set status = $3, decided_by = $4, decided_at = now(), content = coalesce($5::jsonb, content)
    where tenant_id = $1 and id = $2 and status = 'draft'`, [tenantId, id, status, by, content === undefined ? null : JSON.stringify(content)]);
  return (r.rowCount ?? 0) === 1;
}

/** The latest suggestion of each kind for a lead, skipping rejected ones. */
export async function latestFor(q: Queryable, tenantId: string, leadId: string): Promise<Row[]> {
  return (await q.query<Db>(`select distinct on (kind) * from ai.suggestions where tenant_id = $1 and lead_id = $2 and status <> 'rejected'
    order by kind, created_at desc`, [tenantId, leadId])).rows.map(toRow);
}

/** A rep's drafts waiting for approval, newest first. */
export async function drafts(q: Queryable, tenantId: string, userId: string, limit = 20): Promise<Row[]> {
  return (await q.query<Db>("select * from ai.suggestions where tenant_id = $1 and user_id = $2 and status = 'draft' order by created_at desc limit $3", [tenantId, userId, limit])).rows.map(toRow);
}

/** How many suggestions a rep has asked for since a time (for the hourly limit). */
export async function countSince(q: Queryable, tenantId: string, userId: string, since: Date): Promise<number> {
  return (await q.query<{ n: number }>("select count(*)::int n from ai.suggestions where tenant_id = $1 and user_id = $2 and created_at >= $3", [tenantId, userId, since])).rows[0].n;
}

/** A call summary waiting to be written once the call's transcript is in. One per call. */
export async function queueCallSummary(q: Queryable, tenantId: string, s: { leadId: string; userId: string; callId: string }): Promise<boolean> {
  const r = await q.query(`insert into ai.suggestions(tenant_id, lead_id, user_id, kind, status, content, engine, call_id) values ($1,$2,$3,'call_summary','pending','{}'::jsonb,'demo',$4)
    on conflict (tenant_id, call_id) where call_id is not null do nothing`, [tenantId, s.leadId, s.userId, s.callId]);
  return (r.rowCount ?? 0) > 0;
}
/** Writes the summary into its pending row, ready for the rep. */
export async function fillCallSummary(q: Queryable, tenantId: string, id: string, s: { status: "draft" | "rejected"; content: unknown; sources: SourceRef[]; flags: unknown; engine: string; credits: number }): Promise<boolean> {
  const r = await q.query(`update ai.suggestions set status = $3, content = $4::jsonb, sources = $5::jsonb, flags = $6::jsonb, engine = $7, credits = $8
    where tenant_id = $1 and id = $2 and status = 'pending'`, [tenantId, id, s.status, JSON.stringify(s.content), JSON.stringify(s.sources), JSON.stringify(s.flags), s.engine, s.credits]);
  return (r.rowCount ?? 0) === 1;
}
