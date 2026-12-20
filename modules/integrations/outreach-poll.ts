/**
 * The polling fallback for email sequences. A connected account whose webhook isn't delivering (never registered, paused
 * by the provider after failures, or not confirmed today), and every business on the lent platform account, has its
 * active enrolments' activity read on a schedule. What comes back goes through the same once-only event path as a
 * webhook, so the timeline and the internal events are the same either way.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";
import { withSystem } from "@/shared/db/tenant";
import { getAdapter, listAdapters, resolve, type NormalizedWebhook } from "./catalog";
import { invoke } from "./call";
import type { OutreachActivityKind } from "./ports";
import { asPlatform } from "./runtime";
import { processEvent } from "./webhooks";

/** Minutes between polls of email-sequence activity when webhooks aren't delivering. */
export const POLL_EVERY_MIN = 15;
const PER_TENANT = 25;
const HEALTH_CHECK_HOURS = 24;

const KIND: Partial<Record<OutreachActivityKind, NormalizedWebhook["kind"]>> = {
  sent: "email.sent", opened: "email.opened", clicked: "email.clicked", replied: "email.replied", bounced: "email.bounced", unsubscribed: "prospect.unsubscribed", finished: "sequence.finished",
};
/** A status the enrolment already shows was reported (by a webhook or an earlier poll): don't record it twice. */
const SHOWN: Partial<Record<NormalizedWebhook["kind"], string>> = { "email.replied": "replied", "email.bounced": "bounced", "prospect.unsubscribed": "unsubscribed", "sequence.finished": "finished" };

/** Checks the registered webhook once a day; returns whether it's delivering. */
async function webhookDelivering(q: Queryable, providerKey: string): Promise<boolean> {
  const c = (await q.query<{ webhook_external_id: string | null; webhook_ok: boolean; webhook_checked_at: Date | null }>(
    "select webhook_external_id, webhook_ok, webhook_checked_at from integrations.tenant_connections where provider_key = $1 and status = 'active'", [providerKey])).rows[0];
  if (!c) return false;                 // the lent platform account: always polled
  if (!c.webhook_external_id) return false;
  if (c.webhook_checked_at && +c.webhook_checked_at > Date.now() - HEALTH_CHECK_HOURS * 3600_000) return c.webhook_ok;
  let ok = false;
  try { ok = (await invoke(q, "outreach", "webhookHealthy", [c.webhook_external_id], { only: providerKey, payload: {} })).value; } catch { ok = false; }
  await q.query("update integrations.tenant_connections set webhook_ok = $2, webhook_checked_at = now() where provider_key = $1", [providerKey, ok]);
  return ok;
}

/**
 * One business: poll its due enrolments. Returns how many provider events were recorded. The webhook health check runs
 * in its own transaction first (see pollOutreach), because reading the business's key locks its connection row from a
 * separate transaction. (A bounce found by polling already sits on the provider's side, so there's nothing to block there.)
 */
export async function pollTenant(q: Queryable, tenantId: string, providerKey: string): Promise<number> {
  const due = (await q.query<{ id: string; external_id: string; status: string; since: Date }>(`select id, external_id, status, coalesce(polled_at, created_at) - interval '1 hour' since
    from integrations.outreach_enrolments where provider_key = $1 and status in ('active','paused')
      and (polled_at is null or polled_at < now() - make_interval(mins => $2)) order by polled_at nulls first limit $3`, [providerKey, POLL_EVERY_MIN, PER_TENANT])).rows;
  let n = 0;
  for (const en of due) {
    let acts;
    try { acts = (await invoke(q, "outreach", "getActivity", [en.external_id, en.since.toISOString()], { only: providerKey, payload: { enrolment: en.id } })).value; }
    catch { continue; }                 // the runtime logged it; this enrolment is tried again next run
    let status = en.status;
    for (const a of acts) {
      const kind = KIND[a.kind];
      if (!kind || (SHOWN[kind] && SHOWN[kind] === status)) continue;
      const e: NormalizedWebhook = { eventId: `poll:${en.id}:${kind}:${a.at}`.slice(0, 200), kind, externalId: en.external_id, at: a.at, detail: { channel: "email", threadId: a.threadId } };
      if ((await processEvent(q, providerKey, tenantId, e, e.eventId, false, "poll")) === "published") n++;
      if (SHOWN[kind]) status = SHOWN[kind]!;
    }
    await q.query("update integrations.outreach_enrolments set polled_at = now() where id = $1", [en.id]);
  }
  return n;
}

/** Scheduled: every business with a switched-on sequencer account that needs polling. */
export async function pollOutreach(): Promise<{ tenants: number; events: number }> {
  const keys = listAdapters().filter((d) => d.key !== "mock" && d.ownership === "tenant" && d.ports.outreach && resolve("outreach", d.key)).map((d) => d.key);
  let tenants = 0, events = 0;
  for (const key of keys) {
    const ids = await asPlatform(async (q) => (await q.query<{ tenant_id: string }>(`
      select tenant_id from integrations.tenant_connections where provider_key = $1 and status = 'active'
        and (not webhook_ok or webhook_checked_at is null or webhook_checked_at < now() - make_interval(hours => $2))
      union
      select tenant_id from integrations.outreach_platform_access a where a.provider_key = $1 and $3
        and not exists (select 1 from integrations.tenant_connections c where c.tenant_id = a.tenant_id and c.provider_key = $1 and c.status = 'active')`,
      [key, HEALTH_CHECK_HOURS, !!getAdapter(key)?.platformAccount])).rows.map((r) => r.tenant_id));
    for (const t of ids) {
      tenants++;
      try {
        if (await withSystem(t, (q) => webhookDelivering(q, key))) continue;
        events += await withSystem(t, (q) => pollTenant(q, t, key));
      }
      catch (e) { console.warn(JSON.stringify({ level: "warn", msg: "outreach poll failed", provider: key.slice(0, 60), error: (e as Error).message.slice(0, 160) })); }
    }
  }
  return { tenants, events };
}
