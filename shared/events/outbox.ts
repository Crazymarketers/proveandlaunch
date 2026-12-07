/**
 * The transactional outbox: the only way a module announces something happened. Events are written in the caller's
 * transaction, so they exist only if the change commits. Event types and payloads live in ./contracts.ts.
 */

import type { Queryable } from "@/shared/db/client";
import type { ProveAndLaunchEvent } from "./contracts";

/**
 * Writes the event in the caller's transaction (transactional outbox), so it exists only if the change commits.
 * A worker (Inngest, later) reads unpublished rows and delivers them.
 */
export async function publish(q: Queryable, event: ProveAndLaunchEvent): Promise<number> {
  // No RETURNING: tenants may write to the outbox but not read it, and RETURNING needs read access.
  const id = Number((await q.query<{ id: string }>("select nextval('platform.events_outbox_id_seq') id")).rows[0].id);
  await q.query(
    `insert into platform.events_outbox(id, tenant_id, type, actor_user_id, payload)
     values ($1, coalesce($2::uuid, app.current_tenant()), $3, app.current_user_id(), $4::jsonb)`,
    [id, event.tenantId ?? null, event.type, JSON.stringify(event.payload)],
  );
  return id;
}

/**
 * Writes many events in one round trip, in the caller's transaction (same rules as publish()). For bulk work such as a
 * lead import, where one publish per row would cost two round trips each. Ids come from the outbox's own sequence, in
 * list order.
 */
export async function publishMany(q: Queryable, events: ProveAndLaunchEvent[]): Promise<void> {
  if (!events.length) return;
  await q.query(
    `insert into platform.events_outbox(tenant_id, type, actor_user_id, payload)
     select coalesce(e.tenant_id, app.current_tenant()), e.type, app.current_user_id(), e.payload
     from unnest($1::uuid[], $2::text[], $3::jsonb[]) with ordinality as e(tenant_id, type, payload, n) order by e.n`,
    [events.map((e) => e.tenantId ?? null), events.map((e) => e.type), events.map((e) => JSON.stringify(e.payload))],
  );
}
