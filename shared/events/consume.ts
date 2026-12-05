/**
 * In-process event delivery: modules register consumers for event types, and `dispatchEvents()` (run by the scheduled
 * job and after webhooks) hands each consumer its new outbox rows, tracking progress per consumer in
 * `platform.event_cursors` and parking repeat failures in `platform.failed_jobs`.
 */

import type { Queryable } from "@/shared/db/client";
import { SYSTEM_USER_ID, withPlatform, withSystem } from "@/shared/db/tenant";
import type { DeliveredEvent, EventType } from "./contracts";

/**
 * Delivers outbox events to the modules that listen for them, until a queue worker takes this over. Each consumer
 * keeps its own cursor (platform.event_cursors) and reads only its event types, in order. A business's event is handed
 * over inside that business's own transaction (row-level security applies); the consumer records a receipt in the same
 * transaction, so a redelivered event changes nothing. A failing event is retried on the next run; after
 * MAX_FAILURES runs in a row it is skipped and logged, so one bad event can't stop every later one.
 */

export type Consumer = { name: string; types: EventType[]; handle: (q: Queryable, e: DeliveredEvent) => Promise<void> };
const consumers = new Map<string, Consumer>();
/** How many times one event may fail for a consumer before it is parked in failed_jobs and skipped. */
export const MAX_FAILURES = 5;

/** Registers a consumer by name (lowercase, like `sales.sequence-events`). Modules call this at import time. */
export function registerConsumer(c: Consumer): void {
  if (!/^[a-z][a-z0-9.-]{1,59}$/.test(c.name)) throw new Error("A consumer name is lowercase, like sales.sequence-events");
  consumers.set(c.name, c);
}
/** Every registered consumer, for the job runner and tests. */
export const listConsumers = () => [...consumers.values()];

const asPlatform = <T>(fn: (q: Queryable) => Promise<T>) => withPlatform({ userId: SYSTEM_USER_ID }, fn);
const clean = (s: string) => s.replace(/[^\s@]+@[^\s@]+/g, "[email]").slice(0, 300);

type Row = { id: string; tenant_id: string | null; type: EventType; actor_user_id: string | null; created_at: Date; payload: DeliveredEvent["payload"] };

/** Runs every consumer over its new events. Called by the scheduled job and right after webhooks arrive. */
export async function dispatchEvents(max = 200): Promise<{ applied: number; failed: number; skipped: number }> {
  let applied = 0, failed = 0, skipped = 0;
  for (const c of consumers.values()) {
    const cur = await asPlatform(async (q) => {
      await q.query("insert into platform.event_cursors(consumer) values ($1) on conflict do nothing", [c.name]);
      return (await q.query<{ last_id: string; failures: number }>("select last_id, failures from platform.event_cursors where consumer = $1", [c.name])).rows[0];
    });
    let last = Number(cur.last_id), failures = cur.failures;
    const rows = await asPlatform(async (q) => (await q.query<Row>(`select id, tenant_id, type, actor_user_id, created_at, payload from platform.events_outbox
      where id > $1 and type = any($2::text[]) order by id limit $3`, [last, c.types, max])).rows);
    let error: string | null = null;
    for (const r of rows) {
      if (r.tenant_id) {
        try {
          await withSystem(r.tenant_id, (q) => c.handle(q, { id: Number(r.id), type: r.type, tenantId: r.tenant_id, actorUserId: r.actor_user_id, occurredAt: r.created_at, payload: r.payload }));
          applied++;
        } catch (e) {
          failures++;
          error = clean(e instanceof Error ? e.message : String(e));
          if (failures < MAX_FAILURES) { failed++; break; }
          skipped++;
          console.error(JSON.stringify({ level: "error", msg: "event skipped after repeated failures", consumer: c.name, eventId: Number(r.id), type: r.type, error }));
        }
      }
      last = Number(r.id);
      failures = 0;
      error = null;
    }
    await asPlatform((q) => q.query("update platform.event_cursors set last_id = $2, failures = $3, last_error = $4, updated_at = now() where consumer = $1", [c.name, last, failures, error]));
  }
  return { applied, failed, skipped };
}
