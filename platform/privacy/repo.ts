/** All SQL for the privacy schema. */
import "server-only";
import type { Queryable } from "@/shared/db/client";

/** One opt-out as the console shows it: masked, never the full address or number. */
export type OptOutRow = { id: string; kind: "email" | "phone"; masked: string; source: "person" | "business" | "console" | "deletion"; note: string; tenantId: string | null; createdAt: Date };
/** Opt-out rows, newest first. */
export async function optOuts(q: Queryable, limit = 500): Promise<OptOutRow[]> {
  return (await q.query<{ id: string; kind: OptOutRow["kind"]; masked: string; source: OptOutRow["source"]; note: string; tenant_id: string | null; created_at: Date }>(
    "select id, kind, masked, source, note, tenant_id, created_at from privacy.opt_outs order by created_at desc limit $1", [limit])).rows
    .map((r) => ({ id: r.id, kind: r.kind, masked: r.masked, source: r.source, note: r.note, tenantId: r.tenant_id, createdAt: r.created_at }));
}
/** How many opt-outs are on the list. */
export async function optOutCount(q: Queryable): Promise<number> {
  return (await q.query<{ n: number }>("select count(*)::int n from privacy.opt_outs")).rows[0].n;
}
/**
 * Adds an opt-out (platform staff, console or a finished deletion). False if that fingerprint was already there. Goes
 * through privacy.staff_opt_out so the same collision rules apply as for a business (migration 0084).
 */
export async function addOptOut(q: Queryable, o: { args: [string, string, string | null, string | null]; masked: string; source: "console" | "deletion"; note: string }): Promise<boolean> {
  return !!(await q.query<{ ok: boolean }>("select privacy.staff_opt_out($1, $2, $3, $4, $5, $6, $7) ok", [...o.args, o.masked, o.source, o.note])).rows[0]?.ok;
}
/** Removes an opt-out and returns its masked value. */
export async function removeOptOut(q: Queryable, id: string): Promise<{ masked: string } | null> {
  return (await q.query<{ masked: string }>("delete from privacy.opt_outs where id = $1 returning masked", [id])).rows[0] ?? null;
}

/** A stored deletion request. */
export type RequestRow = { id: string; tenantId: string | null; hashes: string[]; masked: string; email: string | null; phone: string | null; channel: string; note: string;
  status: "open" | "done" | "cancelled"; receivedAt: Date; dueAt: Date; closedAt: Date | null; closeReason: string | null; result: { businesses?: number; people?: number; leads?: number } };
type RequestDb = { id: string; tenant_id: string | null; hashes: string[]; masked: string; email: string | null; phone: string | null; channel: string; note: string; status: RequestRow["status"];
  received_at: Date; due_at: Date; closed_at: Date | null; close_reason: string | null; result: RequestRow["result"] };
const toRequest = (r: RequestDb): RequestRow => ({ id: r.id, tenantId: r.tenant_id, hashes: r.hashes, masked: r.masked, email: r.email, phone: r.phone, channel: r.channel, note: r.note,
  status: r.status, receivedAt: r.received_at, dueAt: r.due_at, closedAt: r.closed_at, closeReason: r.close_reason, result: r.result ?? {} });

/** Deletion requests, optionally for one business. */
export async function requests(q: Queryable, tenantId?: string): Promise<RequestRow[]> {
  const where = tenantId ? "where tenant_id = $1" : "";
  return (await q.query<RequestDb>(`select id, tenant_id, hashes, masked, email::text, phone, channel, note, status, received_at, due_at, closed_at, close_reason, result
    from privacy.deletion_requests ${where} order by (status = 'open') desc, due_at asc, received_at desc limit 500`, tenantId ? [tenantId] : [])).rows.map(toRequest);
}
/** One deletion request. */
export async function getRequest(q: Queryable, id: string): Promise<RequestRow | null> {
  const r = await q.query<RequestDb>(`select id, tenant_id, hashes, masked, email::text, phone, channel, note, status, received_at, due_at, closed_at, close_reason, result
    from privacy.deletion_requests where id = $1`, [id]);
  return r.rows[0] ? toRequest(r.rows[0]) : null;
}
/** An open deletion request for any of these hashes, if there is one. */
export async function openRequestFor(q: Queryable, hashes: string[]): Promise<string | null> {
  return (await q.query<{ id: string }>("select id from privacy.deletion_requests where status = 'open' and hashes && $1::text[] limit 1", [hashes])).rows[0]?.id ?? null;
}
/** Stores a deletion request. */
export async function addRequest(q: Queryable, r: { tenantId: string | null; hashes: string[]; masked: string; email: string | null; phone: string | null; channel: string; note: string; by: string }): Promise<{ id: string; dueAt: Date }> {
  const row = (await q.query<{ id: string; due_at: Date }>(`insert into privacy.deletion_requests(tenant_id, hashes, masked, email, phone, channel, note, created_by)
    values ($1,$2,$3,$4,$5,$6,$7,$8) returning id, due_at`, [r.tenantId, r.hashes, r.masked, r.email, r.phone, r.channel, r.note, r.by])).rows[0];
  return { id: row.id, dueAt: row.due_at };
}
/** Closes a request and forgets the plain email and phone. Returns false when it was already closed. */
export async function closeRequest(q: Queryable, id: string, c: { status: "done" | "cancelled"; by: string; reason: string | null; result: Record<string, number> }): Promise<boolean> {
  return ((await q.query(`update privacy.deletion_requests set status = $2, closed_at = now(), closed_by = $3, close_reason = $4, result = $5::jsonb, email = null, phone = null
    where id = $1 and status = 'open'`, [id, c.status, c.by, c.reason, JSON.stringify(c.result)])).rowCount ?? 0) > 0;
}
/** Open requests due within the given days, and whether they're late. */
export async function dueSoon(q: Queryable, days: number): Promise<{ id: string; dueAt: Date; late: boolean }[]> {
  return (await q.query<{ id: string; due_at: Date; late: boolean }>("select id, due_at, due_at < now() late from privacy.deletion_requests where status = 'open' and due_at < now() + make_interval(days => $1) order by due_at", [days])).rows
    .map((r) => ({ id: r.id, dueAt: r.due_at, late: r.late }));
}
