import type { Queryable } from "@/shared/db/client";

/** The ai module's own table. Every query runs inside the caller's business transaction (RLS). */
/** What a suggestion is. reply, sms, meeting, stage and reassign are prepared by Autopilot and wait for a person (0060). */
export type Kind = "brief" | "follow_up" | "summary" | "call_summary" | "reply" | "sms" | "meeting" | "stage" | "reassign";
/** Where a suggestion is: being written, ready, a draft waiting for the rep, approved or rejected. */
export type Status = "pending" | "ready" | "draft" | "approved" | "rejected";
/** A source an answer cited, by id and label. */
export type SourceRef = { id: string; label: string; kind: string };
/** A stored suggestion. */
export type Row = { id: string; leadId: string; userId: string; kind: Kind; status: Status; content: Record<string, unknown>; sources: SourceRef[];
  flags: { id: string; label: string }[]; engine: "demo" | "live"; credits: number; createdAt: Date; decidedAt: Date | null; callId: string | null; why: string | null; decidedBy: string | null };

type Db = { id: string; lead_id: string; user_id: string; kind: Kind; status: Status; content: Record<string, unknown>; sources: SourceRef[]; flags: { id: string; label: string }[];
  engine: "demo" | "live"; credits: number; created_at: Date; decided_at: Date | null; call_id: string | null; why: string | null; decided_by: string | null };
const toRow = (r: Db): Row => ({ id: r.id, leadId: r.lead_id, userId: r.user_id, kind: r.kind, status: r.status, content: r.content, sources: r.sources, flags: r.flags,
  engine: r.engine, credits: r.credits, createdAt: r.created_at, decidedAt: r.decided_at, callId: r.call_id, why: r.why ?? null, decidedBy: r.decided_by ?? null });

/** Stores a new suggestion and returns it. */
export async function insert(q: Queryable, tenantId: string, s: { leadId: string; userId: string; kind: Kind; status: Status; content: unknown; sources: SourceRef[]; flags: unknown; engine: string; credits: number;
  why?: string | null; dedupe?: string | null }): Promise<Row> {
  const r = await q.query<Db>(`insert into ai.suggestions(tenant_id, lead_id, user_id, kind, status, content, sources, flags, engine, credits, why, dedupe)
    values ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb,$9,$10,$11,$12) returning *`,
    [tenantId, s.leadId, s.userId, s.kind, s.status, JSON.stringify(s.content), JSON.stringify(s.sources), JSON.stringify(s.flags), s.engine, s.credits, s.why?.slice(0, 300) ?? null, s.dedupe ?? null]);
  return toRow(r.rows[0]);
}

/** Whether this piece of Autopilot work was already prepared once (whatever happened to it since). */
export async function hasDedupe(q: Queryable, tenantId: string, dedupe: string): Promise<boolean> {
  return (await q.query("select 1 from ai.suggestions where tenant_id = $1 and dedupe = $2", [tenantId, dedupe])).rowCount! > 0;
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

// ---------- Autopilot's approval queue ----------

/** Kinds that wait in Autopilot's approval queue. Call and meeting summaries are confirmed where they happened. */
export const QUEUE_KINDS: Kind[] = ["follow_up", "reply", "sms", "meeting", "stage", "reassign"];

/** Drafts waiting in the queue: one person's (userId) or, with null, everyone's in the business (the owner). */
export async function queue(q: Queryable, tenantId: string, userId: string | null, limit = 100): Promise<Row[]> {
  return (await q.query<Db>(`select * from ai.suggestions where tenant_id = $1 and status = 'draft' and kind = any($2::text[]) and ($3::uuid is null or user_id = $3)
    order by created_at desc limit $4`, [tenantId, QUEUE_KINDS, userId, limit])).rows.map(toRow);
}

/** Saves an edit to a draft before it's approved. Only a draft can change. */
export async function editDraft(q: Queryable, tenantId: string, id: string, content: unknown): Promise<boolean> {
  return ((await q.query("update ai.suggestions set content = $3::jsonb where tenant_id = $1 and id = $2 and status = 'draft'", [tenantId, id, JSON.stringify(content)])).rowCount ?? 0) === 1;
}

/** Puts an approved draft back when sending it failed, so the person can try again. */
export async function reopen(q: Queryable, tenantId: string, id: string): Promise<void> {
  await q.query("update ai.suggestions set status = 'draft', decided_by = null, decided_at = null where tenant_id = $1 and id = $2 and status = 'approved'", [tenantId, id]);
}

/** Recent queue work for the live activity feed: created and decided, newest first. */
export async function recent(q: Queryable, tenantId: string, userId: string | null, limit = 40): Promise<Row[]> {
  return (await q.query<Db>(`select * from ai.suggestions where tenant_id = $1 and status <> 'pending' and ($2::uuid is null or user_id = $2)
    order by coalesce(decided_at, created_at) desc limit $3`, [tenantId, userId, limit])).rows.map(toRow);
}

/** Counts per person since a time: drafted, approved and rejected, and approved replies. */
export async function countsByUser(q: Queryable, tenantId: string, since: Date) {
  return (await q.query<{ user_id: string; drafted: number; approved: number; rejected: number; replies: number; waiting: number }>(`select user_id,
      count(*) filter (where created_at >= $2)::int drafted,
      count(*) filter (where status = 'approved' and decided_at >= $2)::int approved,
      count(*) filter (where status = 'rejected' and decided_at >= $2)::int rejected,
      count(*) filter (where status = 'approved' and decided_at >= $2 and kind = 'reply')::int replies,
      count(*) filter (where status = 'draft' and kind = any($3::text[]))::int waiting
    from ai.suggestions where tenant_id = $1 group by user_id`, [tenantId, since, QUEUE_KINDS])).rows
    .map((r) => ({ userId: r.user_id, drafted: r.drafted, approved: r.approved, rejected: r.rejected, replies: r.replies, waiting: r.waiting }));
}
