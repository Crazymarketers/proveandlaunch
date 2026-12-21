/** The billing module's credit ledger as functions other modules may call, inside the caller's transaction. */
import "server-only";
import type { Queryable } from "@/shared/db/client";

/** Why a ledger entry was written; every credit movement has exactly one reason. */
export type LedgerKind = "purchase" | "promo" | "promotion" | "correction" | "refund" | "adjustment" | "opening" | "usage" | "transfer";

/**
 * A business's credit balance: the sum of its ledger lines. Balances are never stored, so they can't drift from the
 * history.
 */
export async function balance(q: Queryable, tenantId: string): Promise<number> {
  return (await q.query<{ b: number }>("select coalesce(sum(delta),0)::int b from billing.credit_ledger where tenant_id = $1", [tenantId])).rows[0].b;
}
/**
 * The balance to check before spending: first takes the business's spend lock for the rest of the transaction, so two
 * charges (any product, and the SMS gateway's messaging.gw_accept, which takes the same lock through
 * billing.sms_balance_ucr) can't both pass the check and spend the same last credits (finding S-025). Call it inside
 * the transaction that will write the usage line. Read-only screens use {@link balance}.
 */
export async function spendableBalance(q: Queryable, tenantId: string): Promise<number> {
  await q.query("select pg_advisory_xact_lock(hashtextextended('billing.spend:' || $1::text, 0))", [tenantId]);
  return balance(q, tenantId);
}
/** Every business's balance, for the super admin console. */
export async function balances(q: Queryable): Promise<Map<string, number>> {
  const r = await q.query<{ tenant_id: string; b: number }>("select tenant_id, sum(delta)::int b from billing.credit_ledger group by tenant_id");
  return new Map(r.rows.map((x) => [x.tenant_id, x.b]));
}
/**
 * One ledger movement. Usage entries say which price-book operation they paid for (op) and how many units
 * (lookups, call minutes, text parts), so billing can show usage by kind without reading other modules' tables.
 */
export async function addEntry(q: Queryable, e: { tenantId: string; delta: number; reason: string; kind: LedgerKind; actorUserId: string | null; op?: string; units?: number }): Promise<string> {
  const op = e.kind === "usage" ? e.op ?? opFromReason(e.reason) : e.op ?? null;
  const r = await q.query<{ id: string }>("insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id, op, units) values ($1,$2,$3,$4,$5,$6,$7) returning id::text",
    [e.tenantId, e.delta, e.reason, e.kind, e.actorUserId, op, op ? Math.max(0, Math.round(e.units ?? 1)) : null]);
  return r.rows[0]!.id;
}

/**
 * Takes back one console credit line within its undo window (finding S-248). The undo names the exact line, and only
 * the person who made it, on the same business, within `windowSeconds`, can reverse it once. Before this, the undo
 * took any amount from the browser, so anyone with console rights could move credits without a code.
 * Returns the reversed amount, or null when the line can't be undone.
 */
export async function undoEntry(q: Queryable, e: { tenantId: string; entryId: string; actorUserId: string; windowSeconds: number }): Promise<number | null> {
  // One undo at a time per business, so two clicks can't both reverse the same line.
  await q.query("select pg_advisory_xact_lock(hashtext('billing.undo:' || $1))", [e.tenantId]);
  const r = await q.query<{ delta: number }>(
    `select delta from billing.credit_ledger
      where id = $1::bigint and tenant_id = $2 and actor_user_id = $3 and kind in ('purchase','promo','correction','refund')
        and created_at > now() - make_interval(secs => $4)
        and not exists (select 1 from billing.credit_ledger u where u.tenant_id = $2 and u.kind = 'adjustment' and u.reason = 'Undone: line ' || $1)`,
    [e.entryId, e.tenantId, e.actorUserId, e.windowSeconds]);
  const line = r.rows[0];
  if (!line) return null;
  await addEntry(q, { tenantId: e.tenantId, delta: -line.delta, reason: `Undone: line ${e.entryId}`, kind: "adjustment", actorUserId: e.actorUserId });
  return -line.delta;
}

/** For a usage writer that doesn't pass op yet: the same patterns migration 0028 used on older rows. */
function opFromReason(reason: string): string | null {
  if (/^(Contact|Phone) lookup:/.test(reason)) return "lookup";
  if (/^Text,/.test(reason)) return "sms";
  if (/^Call,/.test(reason)) return "minute";
  if (/^AI assistant:/.test(reason)) return "ai";
  if (/^Phone number/.test(reason)) return "number";
  return null;
}

/** Usage of one operation in a period: units and credits. */
export type UsageRow = { op: string; units: number; credits: number };
/** One business's usage by operation in a period (its own billing page). RLS keeps it to the caller's business. */
export async function usageByOp(q: Queryable, tenantId: string, from: Date, to: Date): Promise<UsageRow[]> {
  return (await q.query<UsageRow>(`select coalesce(op, 'other') op, coalesce(sum(units), 0)::int units, coalesce(-sum(delta), 0)::int credits
    from billing.credit_ledger where tenant_id = $1 and kind = 'usage' and created_at >= $2 and created_at < $3 group by 1 order by 3 desc`, [tenantId, from, to])).rows;
}
/** Every business's usage by operation in a period (console revenue view, platform transaction). */
export async function usageByOpAll(q: Queryable, from: Date, to: Date): Promise<UsageRow[]> {
  return (await q.query<UsageRow>(`select coalesce(op, 'other') op, coalesce(sum(units), 0)::int units, coalesce(-sum(delta), 0)::int credits
    from billing.credit_ledger where kind = 'usage' and created_at >= $1 and created_at < $2 group by 1 order by 3 desc`, [from, to])).rows;
}
/** Movements made by people (not usage), newest first. */
export async function movements(q: Queryable, limit: number) {
  const r = await q.query<{ id: string; tenant_id: string; delta: number; reason: string; kind: string; created_at: Date }>(
    "select id::text, tenant_id, delta, reason, kind, created_at from billing.credit_ledger where kind <> 'usage' order by created_at desc, id desc limit $1", [limit]);
  return r.rows.map((x) => ({ id: x.id, tenantId: x.tenant_id, delta: Number(x.delta), reason: x.reason, kind: x.kind, at: x.created_at }));
}
/** Every wallet together for a period: opening + added − used = closing. */
export async function totalsFor(q: Queryable, from: Date, to: Date) {
  const r = (await q.query(`select
      coalesce(sum(delta) filter (where created_at < $1), 0)::bigint opening,
      coalesce(sum(delta) filter (where created_at >= $1 and created_at < $2 and delta > 0), 0)::bigint added,
      coalesce(-sum(delta) filter (where created_at >= $1 and created_at < $2 and delta < 0), 0)::bigint used,
      coalesce(sum(delta) filter (where created_at < $2), 0)::bigint closing
    from billing.credit_ledger`, [from, to])).rows[0];
  return { opening: Number(r.opening), added: Number(r.added), used: Number(r.used), closing: Number(r.closing) };
}

/** Adds a purchase once per reference (a Stripe Checkout Session id). Returns false if it was already credited. */
export async function addPurchase(q: Queryable, e: { tenantId: string; credits: number; ref: string; reason: string; actorUserId: string | null }): Promise<boolean> {
  return !!(await q.query(
    "insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id, ref) values ($1,$2,$3,'purchase',$4,$5) on conflict (tenant_id, ref) where ref is not null do nothing",
    [e.tenantId, e.credits, e.reason, e.actorUserId, e.ref])).rowCount;
}

/** Credits a business used since a date (usage entries are negative). */
export async function usedSince(q: Queryable, tenantId: string, since: Date): Promise<number> {
  return (await q.query<{ n: number }>("select coalesce(-sum(delta), 0)::int n from billing.credit_ledger where tenant_id = $1 and kind = 'usage' and created_at >= $2",
    [tenantId, since])).rows[0].n;
}

/** How each operation's usage reads on the owner's billing page and the console's revenue view. No provider names. */
export const USAGE_KINDS: Record<string, { label: string; unit: string; units: string }> = {
  lookup: { label: "Contact lookups", unit: "lookup", units: "lookups" },
  verify: { label: "Email and phone checks", unit: "check", units: "checks" },
  minute: { label: "Call minutes", unit: "minute", units: "minutes" },
  sms: { label: "Texts", unit: "text part", units: "text parts" },
  sms_gateway: { label: "SMS messages", unit: "text part", units: "text parts" },
  sms_voice: { label: "Voice SMS", unit: "call", units: "calls" },
  sms_email: { label: "Email newsletters", unit: "email", units: "emails" },
  sms_bills: { label: "Airtime and bills", unit: "purchase", units: "purchases" },
  sms_ussd: { label: "USSD menus", unit: "session", units: "sessions" },
  number: { label: "Phone numbers", unit: "number month", units: "number months" },
  ai: { label: "AI summaries and drafts", unit: "request", units: "requests" },
  ai_summary: { label: "AI call summaries", unit: "call", units: "calls" },
  phone_lookup: { label: "Phone lookups", unit: "number", units: "numbers" },
  signals: { label: "Signal searches", unit: "company", units: "companies" },
  text_registration: { label: "Texting registration", unit: "registration", units: "registrations" },
  text_registration_monthly: { label: "Texting registration, monthly", unit: "month", units: "months" },
  sequence_emails: { label: "Sequence emails (shared account)", unit: "10 emails", units: "sets of 10 emails" },
  research_tokens: { label: "Research runs", unit: "1,000 tokens", units: "1,000 tokens" },
  research_prepare: { label: "Research preparation", unit: "experiment", units: "experiments" },
  other: { label: "Other", unit: "item", units: "items" },
};
/** The plain label and unit for an operation, falling back to Other for anything new. */
export const usageKind = (op: string) => USAGE_KINDS[op] ?? USAGE_KINDS.other;

/**
 * Research credits charged per business in a period (super admin console: usage and margin by business). Research
 * operations are the price-book keys that start with "research" (e.g. research_tokens).
 */
export async function researchCreditsByTenant(q: Queryable, from: Date, to: Date): Promise<Map<string, number>> {
  const r = await q.query<{ tenant_id: string; credits: number }>(`select tenant_id, coalesce(-sum(delta), 0)::int credits from billing.credit_ledger
    where kind = 'usage' and op like 'research%' and created_at >= $1 and created_at < $2 group by 1`, [from, to]);
  return new Map(r.rows.map((x) => [x.tenant_id, Number(x.credits)]));
}
/** One business's research credits in a period (its research overview). RLS keeps it to the caller's business. */
export async function researchCredits(q: Queryable, tenantId: string, from: Date, to: Date): Promise<number> {
  return (await q.query<{ c: number }>(`select coalesce(-sum(delta), 0)::int c from billing.credit_ledger
    where tenant_id = $1 and kind = 'usage' and op like 'research%' and created_at >= $2 and created_at < $3`, [tenantId, from, to])).rows[0].c;
}
