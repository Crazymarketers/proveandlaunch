/** The marketing module's own tables. Only this module runs SQL on the marketing schema. */
import "server-only";
import type { Queryable } from "@/shared/db/client";
import type { ApprovalKind } from "@/shared/events/contracts";

/** The kinds of work that need a marketing approval. */
export const KINDS = ["ad_copy", "buyer_profile", "campaign_draft", "extra_paid_round", "over_budget_run"] as const satisfies readonly ApprovalKind[];
/** Where an approval is. */
export type Status = "pending" | "approved" | "rejected" | "withdrawn";
/** The module record an approval came from. */
export type SourceRef = { module: string; id: string };

/** A stored approval. */
export type ApprovalRow = {
  id: string; kind: ApprovalKind; title: string; payload: Record<string, unknown>; editedPayload: Record<string, unknown> | null;
  experimentId: string | null; credits: number | null; sourceRef: SourceRef | null; submittedBy: string; status: Status;
  decidedBy: string | null; note: string | null; decidedAt: Date | null; createdAt: Date;
};
type Raw = {
  id: string; kind: ApprovalKind; title: string; payload: Record<string, unknown>; edited_payload: Record<string, unknown> | null;
  experiment_id: string | null; credits: number | null; source_module: string | null; source_id: string | null; submitted_by: string;
  status: Status; decided_by: string | null; decision_note: string | null; decided_at: Date | null; created_at: Date;
};
const COLS = "id, kind, title, payload, edited_payload, experiment_id, credits, source_module, source_id, submitted_by, status, decided_by, decision_note, decided_at, created_at";
const toRow = (r: Raw): ApprovalRow => ({
  id: r.id, kind: r.kind, title: r.title, payload: r.payload, editedPayload: r.edited_payload, experimentId: r.experiment_id, credits: r.credits,
  sourceRef: r.source_module && r.source_id ? { module: r.source_module, id: r.source_id } : null, submittedBy: r.submitted_by, status: r.status,
  decidedBy: r.decided_by, note: r.decision_note, decidedAt: r.decided_at, createdAt: r.created_at,
});

/** Stores a new approval. Returns null when the same source is already waiting. */
export async function insertApproval(q: Queryable, a: { tenantId: string; kind: ApprovalKind; title: string; payload: Record<string, unknown>;
  experimentId: string | null; credits: number | null; sourceRef: SourceRef | null; submittedBy: string }): Promise<string | null> {
  const r = await q.query<{ id: string }>(
    `insert into marketing.approvals(tenant_id, kind, title, payload, experiment_id, credits, source_module, source_id, submitted_by)
     values ($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9)
     on conflict (tenant_id, source_module, source_id) where source_module is not null do nothing returning id`,
    [a.tenantId, a.kind, a.title, JSON.stringify(a.payload), a.experimentId, a.credits, a.sourceRef?.module ?? null, a.sourceRef?.id ?? null, a.submittedBy]);
  return r.rows[0]?.id ?? null;
}

/** The newest approval filed under a source reference or a repeat of it. References are ids, so they hold no wildcard. */
export async function latestBySource(q: Queryable, ref: SourceRef): Promise<{ id: string; status: Status } | null> {
  return (await q.query<{ id: string; status: Status }>(`select id, status from marketing.approvals where tenant_id = app.current_tenant() and source_module = $1
    and (source_id = $2 or starts_with(source_id, $2 || ':')) order by created_at desc, id limit 1`, [ref.module, ref.id])).rows[0] ?? null;
}

/** One approval, optionally locked for update. */
export async function getApproval(q: Queryable, id: string, lock = false): Promise<ApprovalRow | null> {
  const r = await q.query<Raw>(`select ${COLS} from marketing.approvals where id = $1${lock ? " for update" : ""}`, [id]);
  return r.rows[0] ? toRow(r.rows[0]) : null;
}

/** Approvals filtered by status and who submitted them, newest first. */
export async function listApprovals(q: Queryable, f: { status?: Status; submittedBy?: string; notSubmittedBy?: string; limit?: number }): Promise<ApprovalRow[]> {
  const r = await q.query<Raw>(
    `select ${COLS} from marketing.approvals
     where ($1::text is null or status = $1) and ($2::uuid is null or submitted_by = $2) and ($3::uuid is null or submitted_by <> $3)
     order by created_at desc limit $4`, [f.status ?? null, f.submittedBy ?? null, f.notSubmittedBy ?? null, f.limit ?? 200]);
  return r.rows.map(toRow);
}

/** Pending approvals this person can decide (not their own). */
export async function countPendingFor(q: Queryable, userId: string): Promise<number> {
  return (await q.query<{ n: number }>("select count(*)::int n from marketing.approvals where status = 'pending' and submitted_by <> $1", [userId])).rows[0].n;
}

/** Records a decision on an approval. */
export async function setDecision(q: Queryable, id: string, d: { status: "approved" | "rejected"; decidedBy: string; note: string | null; editedPayload: Record<string, unknown> | null }) {
  await q.query(`update marketing.approvals set status = $2, decided_by = $3, decision_note = $4, edited_payload = $5::jsonb, decided_at = now(), updated_at = now()
    where id = $1`, [id, d.status, d.decidedBy, d.note, d.editedPayload ? JSON.stringify(d.editedPayload) : null]);
}

/** Marks an approval withdrawn. */
export async function setWithdrawn(q: Queryable, id: string) {
  await q.query("update marketing.approvals set status = 'withdrawn', updated_at = now() where id = $1", [id]);
}

/** What can happen to an approval. */
export type HistoryAction = "submitted" | "approved" | "rejected" | "edited_approved" | "withdrawn";
/** Adds an entry to an approval's history. */
export async function addHistory(q: Queryable, e: { tenantId: string; approvalId: string; actorUserId: string | null; action: HistoryAction; note?: string | null }) {
  await q.query("insert into marketing.approval_events(tenant_id, approval_id, actor_user_id, action, note) values ($1,$2,$3,$4,$5)",
    [e.tenantId, e.approvalId, e.actorUserId, e.action, e.note ?? null]);
}
/** An approval's history, oldest first. */
export async function history(q: Queryable, approvalId: string) {
  return (await q.query<{ action: HistoryAction; actor_user_id: string | null; note: string | null; at: Date }>(
    "select action, actor_user_id, note, at from marketing.approval_events where approval_id = $1 order by at, id", [approvalId])).rows
    .map((h) => ({ action: h.action, by: h.actor_user_id, note: h.note, at: h.at }));
}

// ---------- Notifications ----------
/** Why someone is notified. */
export type NotificationKind = "approval_waiting" | "approved" | "rejected" | "edited_approved";
/** Notifies people about an approval. */
export async function notify(q: Queryable, tenantId: string, userIds: string[], kind: NotificationKind, approvalId: string) {
  if (!userIds.length) return;
  await q.query(`insert into marketing.notifications(tenant_id, user_id, kind, approval_id) select $1, u, $2, $3 from unnest($4::uuid[]) u`, [tenantId, kind, approvalId, userIds]);
}
/** A person's notifications with the approval titles, newest first. */
export async function notificationsFor(q: Queryable, userId: string, limit = 50) {
  return (await q.query<{ id: string; kind: NotificationKind; approval_id: string; title: string; created_at: Date; read_at: Date | null }>(
    `select n.id::text, n.kind, n.approval_id, a.title, n.created_at, n.read_at from marketing.notifications n
     join marketing.approvals a on a.id = n.approval_id where n.user_id = $1 order by n.created_at desc, n.id desc limit $2`, [userId, limit])).rows
    .map((n) => ({ id: n.id, kind: n.kind, approvalId: n.approval_id, title: n.title, at: n.created_at, read: n.read_at !== null }));
}
/** Marks all of a person's notifications as read. */
export async function markRead(q: Queryable, userId: string) {
  await q.query("update marketing.notifications set read_at = now() where user_id = $1 and read_at is null", [userId]);
}

// ---------- Budget ----------
/** The business's monthly credit budget, or null for none. */
export async function getBudget(q: Queryable, tenantId: string): Promise<number | null> {
  return (await q.query<{ m: number }>("select monthly_credits m from marketing.budgets where tenant_id = $1", [tenantId])).rows[0]?.m ?? null;
}
/**
 * Sets the monthly budget, or clears it (null = no limit). Clearing keeps the row, with who did it and when: the app has
 * no right to delete budgets, so the old delete failed for every owner who emptied the field (F-034, migration 0123).
 */
export async function setBudgetRow(q: Queryable, tenantId: string, credits: number | null, by: string) {
  await q.query(`insert into marketing.budgets(tenant_id, monthly_credits, updated_by) values ($1,$2,$3)
    on conflict (tenant_id) do update set monthly_credits = excluded.monthly_credits, updated_by = excluded.updated_by, updated_at = now()`, [tenantId, credits, by]);
}
/** Credits spent on research since a time. */
export async function spentSince(q: Queryable, tenantId: string, since: Date): Promise<number> {
  return (await q.query<{ n: number }>("select coalesce(sum(credits), 0)::int n from marketing.spend where tenant_id = $1 and created_at >= $2", [tenantId, since])).rows[0].n;
}
/** Records research spend against the budget. */
export async function addSpend(q: Queryable, s: { tenantId: string; experimentId: string | null; credits: number; approvalId: string | null; actorUserId: string }) {
  await q.query("insert into marketing.spend(tenant_id, experiment_id, credits, approval_id, actor_user_id) values ($1,$2,$3,$4,$5)",
    [s.tenantId, s.experimentId, s.credits, s.approvalId, s.actorUserId]);
}
