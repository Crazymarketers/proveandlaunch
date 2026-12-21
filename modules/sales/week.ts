/**
 * The sales overview's week (handoff screen 3.2): this week's numbers against last week, who on the team is working
 * the floor today, and what needs the owner's decision. All counted from the business's own sales records; a
 * salesperson's numbers cover only their own work (the owner sees the team).
 */

import "server-only";
import type { Actor } from "@/modules/identity/permissions";
import { read, type Ctx, type Result } from "./common";
import { teamSellers } from "./workspace";

/** One week's numbers. */
export type WeekNumbers = { leadsAdded: number; emails: number; calls: number; connects: number; meetings: number; replies: number };
/** One seller's day on the floor. */
export type FloorRow = { id: string; name: string; callsToday: number; connectsToday: number; meetingsWeek: number; overdue: number; open: number; lastActive: Date | null };
/** The overview's week. */
export type WeekOverview = { week: WeekNumbers; last: WeekNumbers; team: FloorRow[]; decisions: { replies: number; meetingsNeedOutcome: number; overdue: number } };

const DAY = 86_400_000;

async function numbers(c: Ctx, from: Date, to: Date): Promise<WeekNumbers> {
  const mine = c.seesTeam ? "" : " and owner_id = $4";
  const args: unknown[] = [c.tenantId, from, to, ...(c.seesTeam ? [] : [c.userId])];
  const a = (await c.q.query<{ emails: number; calls: number; connects: number; replies: number }>(`select
      count(*) filter (where kind = 'email' and user_id is not null)::int emails, count(*) filter (where kind = 'call')::int calls,
      count(*) filter (where kind = 'call' and (call_result = 'reached' or (call_result is null and outcome is not null)))::int connects, count(*) filter (where user_id is null and notes like 'Replied%')::int replies
    from sales.activities where tenant_id = $1 and at >= $2 and at < $3 and lead_id in (select id from sales.leads where tenant_id = $1${mine})`, args)).rows[0];
  const l = (await c.q.query<{ n: number }>(`select count(*)::int n from sales.leads where tenant_id = $1 and created_at >= $2 and created_at < $3${mine}`, args)).rows[0];
  const m = (await c.q.query<{ n: number }>(`select count(*)::int n from sales.meetings where tenant_id = $1 and created_at >= $2 and created_at < $3 and status = 'scheduled'${mine}`, args)).rows[0];
  return { leadsAdded: l.n, emails: a.emails, calls: a.calls, connects: a.connects, meetings: m.n, replies: a.replies };
}

/** This week (last 7 days) against the 7 days before, the team on the floor today, and what needs a decision. */
export function weekOverview(actor: Actor): Promise<Result<WeekOverview>> {
  return read(actor, async (c) => {
    const now = new Date();
    const [week, last] = [await numbers(c, new Date(+now - 7 * DAY), now), await numbers(c, new Date(+now - 14 * DAY), new Date(+now - 7 * DAY))];
    const today = new Date(now); today.setUTCHours(0, 0, 0, 0);
    const sellers = (await teamSellers(c)).filter((s) => c.seesTeam || s.id === c.userId);
    const acts = new Map((await c.q.query<{ user_id: string; calls: number; connects: number; last: Date | null }>(`select user_id, count(*) filter (where kind = 'call' and at >= $2)::int calls,
        count(*) filter (where kind = 'call' and (call_result = 'reached' or (call_result is null and outcome is not null)) and at >= $2)::int connects, max(at) last
      from sales.activities where tenant_id = $1 and user_id is not null and at >= now() - interval '7 days' group by user_id`, [c.tenantId, today])).rows.map((r) => [r.user_id, r]));
    const meets = new Map((await c.q.query<{ owner_id: string; n: number }>(`select owner_id, count(*)::int n from sales.meetings where tenant_id = $1 and created_at >= now() - interval '7 days'
      and status = 'scheduled' group by owner_id`, [c.tenantId])).rows.map((r) => [r.owner_id, r.n]));
    const over = new Map((await c.q.query<{ owner_id: string; n: number }>(`select owner_id, count(*)::int n from sales.leads where tenant_id = $1 and stage not in ('won','lost')
      and next_at < now() group by owner_id`, [c.tenantId])).rows.map((r) => [r.owner_id, r.n]));
    const team = sellers.map((s) => ({ id: s.id, name: s.name, callsToday: acts.get(s.id)?.calls ?? 0, connectsToday: acts.get(s.id)?.connects ?? 0, meetingsWeek: meets.get(s.id) ?? 0,
      overdue: over.get(s.id) ?? 0, open: s.open, lastActive: acts.get(s.id)?.last ?? null }));
    const mine = c.seesTeam ? "" : " and l.owner_id = $2";
    const dArgs = c.seesTeam ? [c.tenantId] : [c.tenantId, c.userId];
    const replies = (await c.q.query<{ n: number }>(`select count(*)::int n from sales.activities a join sales.leads l on l.id = a.lead_id where a.tenant_id = $1 and a.user_id is null
      and a.notes like 'Replied%' and a.at > now() - interval '14 days' and not exists (select 1 from sales.inbox_done d where d.activity_id = a.id)${mine}`, dArgs)).rows[0].n;
    const needOutcome = (await c.q.query<{ n: number }>(`select count(*)::int n from sales.meetings m join sales.leads l on l.id = m.lead_id where m.tenant_id = $1 and m.status = 'scheduled'
      and m.ends_at < now() and m.ends_at > now() - interval '30 days' and m.outcome is null${mine.replace("l.owner_id", "m.owner_id")}`, dArgs)).rows[0].n;
    return { week, last, team, decisions: { replies, meetingsNeedOutcome: needOutcome, overdue: team.reduce((a, t) => a + t.overdue, 0) } };
  });
}
