/**
 * SMS allowances (owner, 20 Dec 2026: "SMS allocation to any staff"). Every department can now send SMS, so the owner
 * decides how much each staff member may spend: a monthly amount, a one-off amount, no limit, or nothing. The owner
 * sends from the business balance without one. Allowances are set only by the owner and never by the person
 * themselves (rule 3); the database holds the same rule (messaging.sms_allowances policies, migration 0091).
 *
 * Spent is what the person's campaigns, and their own sends through the SMS API or SMPP (migration 0106), were really
 * charged in the period; held back is what their running campaigns
 * are still expected to cost. Send checks both before a campaign starts (startCampaign), so a staff member can't
 * start more than they have left. The business balance is still the real limit: an allowance never adds credits.
 */
import "server-only";
import { z } from "zod";
import type { Actor } from "@/modules/identity/permissions";
import { listPeople } from "@/modules/identity/directory";
import type { Queryable } from "@/shared/db/client";
import { audit } from "@/shared/security/audit";
import { asBusiness } from "./access";

/** How an allowance works: an amount each calendar month (UTC), a one-off amount, no limit, or no sending. */
export const ALLOWANCE_KINDS = ["monthly", "total", "unlimited", "none"] as const;
/** One of {@link ALLOWANCE_KINDS}. */
export type AllowanceKind = (typeof ALLOWANCE_KINDS)[number];

/** One person's allowance and what is left of it. `leftUcr` is null when there is no limit (unlimited, or the owner). */
export type Allowance = { userId: string; name: string; role: string; kind: AllowanceKind | "owner"; creditsUcr: number;
  since: Date | null; spentUcr: number; heldUcr: number; leftUcr: number | null; updatedAt: Date | null };

type Row = { kind: AllowanceKind; credits_ucr: string; since: Date; updated_at: Date };

/** Where the period being counted starts: the month's first day for monthly, when it was last set for one-off. */
function periodStart(a: Row): Date {
  if (a.kind !== "monthly") return a.since;
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/**
 * What one person has spent since `from` and what their running campaigns still hold back, in µcr. Runs in the
 * caller's transaction under its row-level security: the owner sees everyone's campaigns, a person their own.
 */
export async function spentAndHeld(q: Queryable, tenantId: string, userId: string, from: Date): Promise<{ spent: number; held: number }> {
  const r = (await q.query<{ spent: string; held: string }>(`
    select (coalesce((select sum(m.price_ucr) from messaging.messages m join messaging.campaigns c on c.id = m.campaign_id
                     where c.tenant_id = $1 and c.started_by = $2 and m.accepted_at >= $3), 0)
            -- Plus what the person sent themselves over the API or SMPP with their SMS sign-in (0106). The gateway's
            -- messaging.allowance_refusal adds up the same two sums.
            + coalesce((select sum(m.price_ucr) from messaging.messages m
                     where m.tenant_id = $1 and m.sent_by = $2 and m.accepted_at >= $3), 0))::text spent,
           coalesce((select sum(c.allowance_ucr * greatest(c.recipients - c.accepted - c.refused, 0) / greatest(c.recipients, 1))
                     from messaging.campaigns c
                     where c.tenant_id = $1 and c.started_by = $2 and c.status in ('running','paused') and c.allowance_ucr is not null), 0)::bigint::text held`,
    [tenantId, userId, from])).rows[0];
  return { spent: Number(r.spent), held: Number(r.held) };
}

/** Reads one person's allowance row, locked when `lock` (Send holds it so two starts can't both use the last credits). */
async function readRow(q: Queryable, tenantId: string, userId: string, lock = false): Promise<Row | null> {
  return (await q.query<Row>(`select kind, credits_ucr::text, since, updated_at from messaging.sms_allowances
    where tenant_id = $1 and user_id = $2${lock ? " for update" : ""}`, [tenantId, userId])).rows[0] ?? null;
}

/** Builds the view of one person's allowance from its row (or none). */
async function view(q: Queryable, tenantId: string, p: { id: string; name: string; role: string }, row: Row | null): Promise<Allowance> {
  if (p.role === "owner") return { userId: p.id, name: p.name, role: p.role, kind: "owner", creditsUcr: 0, since: null, spentUcr: 0, heldUcr: 0, leftUcr: null, updatedAt: null };
  const kind = row?.kind ?? "none";
  const credits = Number(row?.credits_ucr ?? 0);
  const { spent, held } = row && kind !== "none" ? await spentAndHeld(q, tenantId, p.id, periodStart(row)) : { spent: 0, held: 0 };
  const left = kind === "unlimited" ? null : kind === "none" ? 0 : Math.max(0, credits - spent - held);
  return { userId: p.id, name: p.name, role: p.role, kind, creditsUcr: credits, since: row?.since ?? null, spentUcr: spent, heldUcr: held, leftUcr: left, updatedAt: row?.updated_at ?? null };
}

/**
 * Checks, inside Send's transaction, that `costUcr` fits what the person has left; returns the refusal to show, or
 * null when it fits. The owner always fits (the business balance is their limit). The row stays locked to commit.
 */
export async function allowanceRefusal(q: Queryable, tenantId: string, actor: Actor, costUcr: number, unpriced = 0): Promise<string | null> {
  if (actor.role === "owner") return null;
  const row = await readRow(q, tenantId, actor.userId, true);
  if (!row || row.kind === "none") return "You don't have an SMS allowance yet. Ask the owner to give you one, then send again.";
  if (row.kind === "unlimited") return null;
  // A number with no price yet counts as nothing in the estimate, but would be charged in full if a price is published
  // before it goes, so a limited allowance can't take it (security review, 20 Dec 2026).
  if (unpriced > 0) return `${unpriced.toLocaleString("en-GB")} ${unpriced === 1 ? "number has" : "numbers have"} no price yet, so we can't check them against your allowance. Remove them, or ask the owner to send this campaign.`;
  const { spent, held } = await spentAndHeld(q, tenantId, actor.userId, periodStart(row));
  const left = Math.max(0, Number(row.credits_ucr) - spent - held);
  if (costUcr <= left) return null;
  const c = (u: number) => (u / 1_000_000).toLocaleString("en-GB", { maximumFractionDigits: 2 });
  return `This campaign needs about ${c(costUcr)} credits and your SMS allowance has ${c(left)} left${row.kind === "monthly" ? " this month" : ""}. Remove some numbers, or ask the owner for more.`;
}

/**
 * Checks a resume against the allowance of whoever pressed Send: a campaign the owner has since taken the allowance
 * away from, or whose starter has spent past a lowered allowance, can't be resumed by anyone but the owner. The
 * paused campaign's own remaining cost is already in `held`, so this only refuses when the allowance no longer covers it.
 */
export async function resumeRefusal(q: Queryable, tenantId: string, actor: Actor, campaignId: string): Promise<string | null> {
  if (actor.role === "owner") return null;
  const starter = (await q.query<{ started_by: string | null }>("select started_by::text from messaging.campaigns where id = $1", [campaignId])).rows[0]?.started_by;
  if (!starter) return null;
  const row = await readRow(q, tenantId, starter, true);
  if (row?.kind === "unlimited") return null;
  if (!row || row.kind === "none") return "The person who sent this campaign has no SMS allowance now. Ask the owner to resume it or give them an allowance.";
  const { spent, held } = await spentAndHeld(q, tenantId, starter, periodStart(row));
  if (spent + held <= Number(row.credits_ucr)) return null;
  return "The SMS allowance of the person who sent this campaign doesn't cover the rest of it. Ask the owner for more, or to resume it.";
}

/** The signed-in person's own allowance, for the SMS home and the send screens. */
export function myAllowance(actor: Actor): Promise<Allowance> {
  return asBusiness(actor, "sms.send", async (q, tenantId) =>
    view(q, tenantId, { id: actor.userId, name: "", role: actor.role }, actor.role === "owner" ? null : await readRow(q, tenantId, actor.userId)));
}

/** Everyone in the business with their allowance and what is left, for the owner's Allowances screen. */
export function listAllowances(actor: Actor): Promise<Allowance[]> {
  return asBusiness(actor, "sms.allocate", async (q, tenantId) => {
    const people = (await listPeople(q, tenantId)).filter((p) => p.status !== "disabled");
    const rows = new Map((await q.query<Row & { user_id: string }>(
      "select user_id::text, kind, credits_ucr::text, since, updated_at from messaging.sms_allowances where tenant_id = $1", [tenantId])).rows.map((r) => [r.user_id, r]));
    const out: Allowance[] = [];
    for (const p of people) out.push(await view(q, tenantId, p, rows.get(p.id) ?? null));
    return out;
  });
}

const SetAllowance = z.object({
  userId: z.string().uuid(),
  kind: z.enum(ALLOWANCE_KINDS),
  /** Whole credits for monthly and one-off; ignored otherwise. */
  credits: z.number().int().min(0).max(1_000_000_000).optional(),
}).strict();

/**
 * Sets one staff member's allowance. Owner only (sms.allocate), never the owner themselves and never another owner.
 * Setting a one-off amount starts its count again from now, so the owner tops someone up by setting it again.
 * Writes sms.allowance_set to the audit log in the same transaction, with the old and new values.
 */
export function setAllowance(actor: Actor, meta: { ip: string; userAgent: string }, input: unknown): Promise<{ ok: true; message: string; data: undefined } | { ok: false; error: string; field?: string }> {
  return asBusiness(actor, "sms.allocate", async (q, tenantId) => {
    const p = SetAllowance.safeParse(input);
    if (!p.success) return { ok: false, error: "Choose who it's for and how much, in whole credits.", field: "credits" };
    const { userId, kind } = p.data;
    if (userId === actor.userId) return { ok: false, error: "You send from the business balance, so you don't need an allowance." };
    const person = (await listPeople(q, tenantId)).find((x) => x.id === userId);
    if (!person) return { ok: false, error: "That person isn't in your business. Refresh the list and try again." };
    if (person.role === "owner") return { ok: false, error: "Owners send from the business balance, so they don't need an allowance." };
    if ((kind === "monthly" || kind === "total") && !p.data.credits) return { ok: false, error: "Enter how many credits, more than 0.", field: "credits" };
    const ucr = kind === "monthly" || kind === "total" ? p.data.credits! * 1_000_000 : 0;
    const before = await readRow(q, tenantId, userId, true);
    await q.query(`insert into messaging.sms_allowances(tenant_id, user_id, kind, credits_ucr, since, set_by, updated_at)
      values ($1, $2, $3, $4, now(), $5, now())
      on conflict (tenant_id, user_id) do update set kind = excluded.kind, credits_ucr = excluded.credits_ucr, since = now(),
        set_by = excluded.set_by, updated_at = now()`, [tenantId, userId, kind, ucr, actor.userId]);
    // A lowered allowance pauses what it no longer covers, so the owner's limit holds from now, not from the next Send.
    let paused = 0;
    if (kind !== "unlimited") {
      const { spent, held } = kind === "none" ? { spent: 0, held: 1 } : await spentAndHeld(q, tenantId, userId, kind === "monthly" ? periodStart({ kind, since: new Date() } as Row) : new Date());
      if (spent + held > ucr) {
        const ids = (await q.query<{ id: string }>("select id::text from messaging.campaigns where tenant_id = $1 and started_by = $2 and status = 'running'", [tenantId, userId])).rows;
        for (const c of ids) if ((await q.query<{ ok: boolean }>("select messaging.set_campaign_state($1, 'pause') ok", [c.id])).rows[0].ok) paused++;
      }
    }
    await audit(q, { action: "sms.allowance_set", targetType: "user", targetId: userId, ip: meta.ip.slice(0, 100), userAgent: meta.userAgent.slice(0, 400),
      metadata: { from: before ? { kind: before.kind, credits: Number(before.credits_ucr) / 1_000_000 } : null, to: { kind, credits: ucr / 1_000_000 }, pausedCampaigns: paused } });
    const words = kind === "none" ? `${person.name} can't send SMS now.` : kind === "unlimited" ? `${person.name} can send SMS with no limit.`
      : `${person.name} can spend ${p.data.credits!.toLocaleString("en-GB")} credits on SMS ${kind === "monthly" ? "each month" : "from now"}.`;
    return { ok: true, message: paused ? `${words} ${paused === 1 ? "Their running campaign is" : `${paused} of their running campaigns are`} paused: the new allowance doesn't cover the rest.` : words, data: undefined };
  });
}
