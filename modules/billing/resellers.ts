/**
 * Resellers (BetaSMS spec phase 3, migration 0097): businesses that sell our SMS credits to their own customers.
 *
 * Billing owns this because it is about who pays whom. The reseller's screens (modules/messaging/resellers.ts) and the
 * console (modules/admin/commands.ts) call these functions with their own transaction after checking the person. The
 * moves that cross two businesses (joining a reseller, moving units, settling what's owed) are definer functions in the
 * database that take ids and amounts only and check the relationship themselves, so a reseller can only ever touch its
 * own customers, never take back credits a customer bought itself, and credits are never made or lost.
 */
import "server-only";
import { randomBytes } from "node:crypto";
import type { Queryable } from "@/shared/db/client";
import { SYSTEM_USER_ID, withPlatform } from "@/shared/db/tenant";
import { audit } from "@/shared/security/audit";
import * as Ledger from "./ledger";
import { assertCan, type Actor } from "@/modules/identity/permissions";
import { listTenants } from "@/modules/identity/directory";

/** Letters and digits without look-alikes (0/O, 1/I), for codes people type from a link or a message. */
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** The signed-in business's place in the reseller tree, from billing.my_reseller(). */
export type MyReseller = {
  isReseller: boolean; level: "reseller" | "super_reseller" | null; code: string | null; active: boolean;
  maxCustomers: number; maxOwedCredits: number; customersTopUp: boolean; customers: number;
  /** Who this business buys from (null when it isn't a reseller's customer), what it owes them and may owe. */
  buysFrom: string | null; owedCredits: number; owedLimit: number;
  /** Whether this business may use the platform's top-up page (a reseller's customer usually buys from its reseller). */
  mayTopUp: boolean;
  /** How customers reach this reseller (its own, set by its owner; migration 0121). */
  supportEmail: string | null; supportPhone: string | null;
  /** How this business reaches the reseller it buys from. */
  buysFromEmail: string | null; buysFromPhone: string | null;
};

/** Reads the caller's own reseller standing (works in any business session). */
export async function myReseller(q: Queryable): Promise<MyReseller> {
  const r = (await q.query("select * from billing.my_reseller()")).rows[0];
  if (!r) return { isReseller: false, level: null, code: null, active: false, maxCustomers: 0, maxOwedCredits: 0, customersTopUp: false, customers: 0, buysFrom: null, owedCredits: 0, owedLimit: 0, mayTopUp: true,
    supportEmail: null, supportPhone: null, buysFromEmail: null, buysFromPhone: null };
  return {
    isReseller: r.is_reseller, level: r.level, code: r.code, active: !!r.active, maxCustomers: r.max_customers ?? 0, maxOwedCredits: r.max_owed_credits ?? 0,
    customersTopUp: !!r.customers_top_up, customers: r.customers ?? 0, buysFrom: r.buys_from, owedCredits: r.owed_credits ?? 0, owedLimit: r.owed_limit ?? 0, mayTopUp: !!r.may_top_up,
    supportEmail: r.support_email, supportPhone: r.support_phone, buysFromEmail: r.buys_from_email, buysFromPhone: r.buys_from_phone,
  };
}

/** One of a reseller's customers as the reseller's list shows it. */
export type ResellerCustomer = { tenantId: string; name: string; joinedAt: Date; balance: number; used30d: number; givenCredits: number; owedCredits: number; owedLimit: number };

/** The caller's customers (only its own; the definer function checks). */
export async function myCustomers(q: Queryable): Promise<ResellerCustomer[]> {
  const r = await q.query("select * from billing.my_reseller_customers()");
  return r.rows.map((x) => ({ tenantId: x.tenant_id, name: x.display_name, joinedAt: x.joined_at, balance: Number(x.balance), used30d: Number(x.used_30d),
    givenCredits: Number(x.given_credits), owedCredits: x.owed_credits, owedLimit: x.owed_limit }));
}

/** One unit movement between a reseller and a customer. */
export type TransferRow = { id: string; customerTenantId: string; credits: number; kind: "give" | "on_credit" | "take_back" | "paid"; reason: string; at: Date };

/** The latest movements the caller made as a reseller, newest first. */
export async function recentTransfers(q: Queryable, limit = 50): Promise<TransferRow[]> {
  // Only moves this business made as a reseller: a reseller that is itself a customer must not read its own
  // reseller's notes (S-266).
  const r = await q.query(`select id::text, customer_tenant_id, credits, kind, reason, created_at from billing.reseller_transfers
    where tenant_id = app.current_tenant() order by id desc limit $1`, [limit]);
  return r.rows.map((x) => ({ id: x.id, customerTenantId: x.customer_tenant_id, credits: x.credits, kind: x.kind, reason: x.reason, at: x.created_at }));
}

/** Why a move was refused, in words a person can act on. `hint` carries the most that would have worked. */
export type MoveRefusal = { error: string; most?: number };

/** Turns the definer functions' refusals into plain words; anything else is a real error and is thrown on. */
function refusal(e: unknown): MoveRefusal {
  const err = e as { message?: string; hint?: string; code?: string };
  const most = err.hint !== undefined && /^-?\d+$/.test(err.hint) ? Math.max(0, Number(err.hint)) : undefined;
  switch (err.message) {
    case "not enough credits": return { error: `You have ${most?.toLocaleString("en-GB") ?? "too few"} credits. Top up first, or move fewer.`, most };
    case "over the owed limit": return { error: `They can owe you ${most?.toLocaleString("en-GB") ?? "no"} more credits. Give the rest as paid, or raise their limit.`, most };
    case "more than can be taken back": return { error: `You can take back at most ${most?.toLocaleString("en-GB") ?? "0"} credits: what you gave them that they haven't used.`, most };
    case "more than owed": return { error: `They owe you ${most?.toLocaleString("en-GB") ?? "0"} credits.`, most };
    case "over the ceiling": return { error: `The most a customer may owe you is ${most?.toLocaleString("en-GB") ?? "0"} credits. Ask us to raise it.`, most };
    case "not your customer": return { error: "That business isn’t one of your customers." };
    case "not a reseller": return { error: "Your reseller account is switched off. Contact us." };
  }
  throw e;
}

/**
 * Moves units to a customer (credits > 0, optionally on credit) or takes back units given (credits < 0). Runs inside a
 * savepoint, so a refusal leaves the caller's transaction usable.
 */
export async function transfer(q: Queryable, p: { customerTenantId: string; credits: number; onCredit: boolean; reason: string }): Promise<{ ok: true; balance: number } | ({ ok: false } & MoveRefusal)> {
  await q.query("savepoint reseller_move");
  try {
    const r = await q.query<{ b: string }>("select billing.reseller_transfer($1, $2, $3, $4) b", [p.customerTenantId, p.credits, p.onCredit, p.reason]);
    await q.query("release savepoint reseller_move");
    return { ok: true, balance: Number(r.rows[0].b) };
  } catch (e) {
    await q.query("rollback to savepoint reseller_move");
    return { ok: false, ...refusal(e) };
  }
}

/** Records money received from a customer for credits given on credit. */
export async function settle(q: Queryable, p: { customerTenantId: string; credits: number; reason: string }): Promise<{ ok: true; owed: number } | ({ ok: false } & MoveRefusal)> {
  await q.query("savepoint reseller_settle");
  try {
    const r = await q.query<{ o: number }>("select billing.reseller_settle($1, $2, $3) o", [p.customerTenantId, p.credits, p.reason]);
    await q.query("release savepoint reseller_settle");
    return { ok: true, owed: r.rows[0].o };
  } catch (e) {
    await q.query("rollback to savepoint reseller_settle");
    return { ok: false, ...refusal(e) };
  }
}

/** Sets how much one customer may owe (up to the platform's ceiling). Returns the old limit. */
export async function setOwedLimit(q: Queryable, customerTenantId: string, limit: number): Promise<{ ok: true; was: number } | ({ ok: false } & MoveRefusal)> {
  await q.query("savepoint reseller_limit");
  try {
    const r = await q.query<{ w: number }>("select billing.reseller_set_limit($1, $2) w", [customerTenantId, limit]);
    await q.query("release savepoint reseller_limit");
    return { ok: true, was: r.rows[0].w };
  } catch (e) {
    await q.query("rollback to savepoint reseller_limit");
    return { ok: false, ...refusal(e) };
  }
}

/** The reseller's switch for whether its customers may also use the platform's top-up page. Returns the old value. */
export async function allowCustomerTopUp(q: Queryable, on: boolean): Promise<boolean> {
  return (await q.query<{ w: boolean }>("select billing.reseller_allow_top_up($1) w", [on])).rows[0].w;
}

/**
 * The reseller's owner sets how its customers reach it (email, phone; empty clears). The database checks the owner and
 * that the business is an active reseller, and audits it. Throws when it isn't allowed.
 */
export async function setContact(q: Queryable, email: string | null, phone: string | null): Promise<void> {
  await q.query("select billing.reseller_set_contact($1, $2)", [email, phone]);
}

/** Whether a reseller sign-up code works (active reseller with room). Safe before the business exists. */
export async function resellerCodeOk(q: Queryable, code: string | null | undefined): Promise<boolean> {
  const c = String(code ?? "").trim().toUpperCase();
  if (!/^[A-Z0-9]{8}$/.test(c)) return false;
  return (await q.query<{ ok: boolean }>("select billing.reseller_code_ok($1) ok", [c])).rows[0].ok;
}

/**
 * Joins the caller's new business to a reseller from a `/sign-up?reseller=` link. A code that doesn't work is ignored:
 * sign-up never fails over it. The database checks the code, room, loops and that nothing was bought yet.
 */
export async function joinReseller(q: Queryable, tenantId: string, code: string | null | undefined, businessName: string): Promise<boolean> {
  const c = String(code ?? "").trim().toUpperCase();
  if (!/^[A-Z0-9]{8}$/.test(c)) return false;
  const done = (await q.query<{ ok: boolean }>("select billing.join_reseller($1, $2) ok", [c, businessName])).rows[0].ok;
  if (done) await audit(q, { action: "reseller.joined", targetType: "business", targetId: tenantId, metadata: { label: "Signed up through a reseller" } });
  return done;
}

// ---------- Super admin ----------

/** One reseller in the console list. */
export type ResellerRow = {
  tenantId: string; name: string; level: "reseller" | "super_reseller"; code: string; maxCustomers: number; maxOwedCredits: number;
  customersTopUp: boolean; active: boolean; customers: number; owed: number; createdAt: Date;
};

/** Every reseller with its customer count and what its customers owe it (platform transaction). */
export async function listResellers(q: Queryable): Promise<ResellerRow[]> {
  const r = await q.query(`select r.*, (select count(*)::int from billing.reseller_customers c where c.reseller_tenant_id = r.tenant_id) customers,
      (select coalesce(sum(owed_credits), 0)::int from billing.reseller_customers c where c.reseller_tenant_id = r.tenant_id) owed
    from billing.resellers r order by r.created_at desc limit 500`);
  return r.rows.map((x) => ({ tenantId: x.tenant_id, name: x.display_name, level: x.level, code: x.code, maxCustomers: x.max_customers, maxOwedCredits: x.max_owed_credits,
    customersTopUp: x.customers_top_up, active: x.active, customers: x.customers, owed: x.owed, createdAt: x.created_at }));
}

/** The reseller row for one business, or null (platform transaction). */
export async function getReseller(q: Queryable, tenantId: string): Promise<ResellerRow | null> {
  return (await listResellers(q)).find((r) => r.tenantId === tenantId) ?? null;
}

/** The reseller a business buys from, or null (platform transaction). */
export async function resellerOf(q: Queryable, tenantId: string): Promise<string | null> {
  return (await q.query<{ r: string }>("select reseller_tenant_id r from billing.reseller_customers where tenant_id = $1", [tenantId])).rows[0]?.r ?? null;
}

/** Makes a business a reseller, or changes its settings (platform transaction). Returns its sign-up code. */
export async function saveReseller(q: Queryable, p: { tenantId: string; name: string; level: "reseller" | "super_reseller"; maxCustomers: number; maxOwedCredits: number; active: boolean; userId: string }): Promise<string> {
  const have = (await q.query<{ code: string }>("select code from billing.resellers where tenant_id = $1", [p.tenantId])).rows[0];
  if (have) {
    await q.query("update billing.resellers set display_name = $2, level = $3, max_customers = $4, max_owed_credits = $5, active = $6 where tenant_id = $1",
      [p.tenantId, p.name, p.level, p.maxCustomers, p.maxOwedCredits, p.active]);
    return have.code;
  }
  for (let i = 0; i < 5; i++) {
    const code = Array.from(randomBytes(8), (x) => CODE_CHARS[x % CODE_CHARS.length]).join("");
    const r = await q.query<{ code: string }>(`insert into billing.resellers(tenant_id, display_name, level, code, max_customers, max_owed_credits, active, created_by)
      values ($1,$2,$3,$4,$5,$6,$7,$8) on conflict (code) do nothing returning code`, [p.tenantId, p.name, p.level, code, p.maxCustomers, p.maxOwedCredits, p.active, p.userId]);
    if (r.rows[0]) return r.rows[0].code;
  }
  throw new Error("couldn't make a reseller code");
}

/**
 * Puts an existing business under a reseller (platform only). Refuses the reseller itself, a loop (the reseller buying
 * from the business), a business that is a reseller under a plain reseller, and a reseller that is full.
 */
export async function addCustomer(q: Queryable, p: { resellerTenantId: string; customerTenantId: string; customerName: string; customerActive: boolean }): Promise<string | null> {
  if (p.resellerTenantId === p.customerTenantId) return "A business can’t be its own customer.";
  if (!p.customerActive) return "Only an active business can be added.";
  const r = await getReseller(q, p.resellerTenantId);
  if (!r || !r.active) return "That business isn’t an active reseller.";
  if (await resellerOf(q, p.customerTenantId)) return "That business already buys from a reseller. Remove it there first.";
  // Walk up from the reseller: if the customer is anywhere above it, adding it would make a loop (S-270).
  for (let up = await resellerOf(q, p.resellerTenantId), i = 0; up && i < 20; up = await resellerOf(q, up), i++)
    if (up === p.customerTenantId) return "That would be a loop: the reseller already buys, directly or not, from this business.";
  if (r.level !== "super_reseller" && await getReseller(q, p.customerTenantId)) return "Only a super reseller can have resellers as customers.";
  if (r.customers >= r.maxCustomers) return `That reseller is full (${r.maxCustomers} customers). Raise its limit first.`;
  await q.query("insert into billing.reseller_customers(tenant_id, reseller_tenant_id, joined_by, display_name) values ($1,$2,'platform',$3)",
    [p.customerTenantId, p.resellerTenantId, p.customerName]);
  return null;
}

/** Whether any of a reseller's customers is itself a reseller (a super reseller can't be downgraded then, S-270). */
export async function hasResellerCustomers(q: Queryable, tenantId: string): Promise<boolean> {
  return (await q.query("select 1 from billing.reseller_customers c join billing.resellers r on r.tenant_id = c.tenant_id where c.reseller_tenant_id = $1 limit 1", [tenantId])).rowCount! > 0;
}

/** Takes a business out from under its reseller (platform only). Returns the reseller it left, or null. */
export async function removeCustomer(q: Queryable, customerTenantId: string): Promise<{ reseller: string; owed: number } | null> {
  const r = await q.query<{ reseller_tenant_id: string; owed_credits: number }>("delete from billing.reseller_customers where tenant_id = $1 returning reseller_tenant_id, owed_credits", [customerTenantId]);
  return r.rows[0] ? { reseller: r.rows[0].reseller_tenant_id, owed: r.rows[0].owed_credits } : null;
}

/** One band of the monthly reseller fee: up to this many credits used in a month, this fee. */
export type FeeTier = { upToCredits: number; feeCredits: number };

/** The monthly fee bands, smallest first (platform transaction). */
export async function feeTiers(q: Queryable): Promise<FeeTier[]> {
  const r = await q.query("select up_to_credits, fee_credits from billing.reseller_fee_tiers order by up_to_credits");
  return r.rows.map((x) => ({ upToCredits: Number(x.up_to_credits), feeCredits: x.fee_credits }));
}

/** Replaces the fee bands (platform transaction). */
export async function saveFeeTiers(q: Queryable, tiers: FeeTier[], userId: string): Promise<void> {
  await q.query("delete from billing.reseller_fee_tiers");
  for (const t of tiers) await q.query("insert into billing.reseller_fee_tiers(up_to_credits, fee_credits, created_by) values ($1,$2,$3)", [t.upToCredits, t.feeCredits, userId]);
}

/** The fee for a month's use: the first band that holds it, or the top band's fee above every band. 0 with no bands. */
export function feeFor(tiers: FeeTier[], used: number): number {
  if (!tiers.length) return 0;
  return (tiers.find((t) => used <= t.upToCredits) ?? tiers[tiers.length - 1]).feeCredits;
}

/**
 * Charges each active reseller last month's traffic fee once (spec rule XIV), on or after the 1st (UTC). The month's
 * fee row and its ledger line (ref reseller_fee:YYYY-MM) are both once-only, so running it every tick is safe.
 * Returns how many were charged.
 */
export async function chargeResellerFees(now = new Date()): Promise<number> {
  const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const from = new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth() - 1, 1));
  const month = from.toISOString().slice(0, 10);
  const { tiers, due } = await withPlatform({ userId: SYSTEM_USER_ID }, async (q) => {
    const tiers = await feeTiers(q);
    if (!tiers.length) return { tiers, due: [] as { tenant_id: string; used_credits: string }[] };
    const due = await q.query<{ tenant_id: string; used_credits: string }>(
      `select t.tenant_id, t.used_credits from billing.reseller_traffic($1::date, $2::date) t
        where not exists (select 1 from billing.reseller_fees f where f.tenant_id = t.tenant_id and f.month = $1::date) limit 200`,
      [month, to.toISOString().slice(0, 10)]);
    return { tiers, due: due.rows };
  });
  let n = 0;
  // One transaction per reseller (S-264), so one failure doesn't undo the others, each under the business's spend
  // lock like any other charge. The fee is a subscription: it is charged even if it takes the balance below zero
  // (sending then waits for a top-up), and the audit entry says so.
  for (const d of due) {
    const charged = await withPlatform({ userId: SYSTEM_USER_ID }, async (q) => {
      const used = Number(d.used_credits);
      const fee = feeFor(tiers, used);
      const r = await q.query("insert into billing.reseller_fees(tenant_id, month, used_credits, fee_credits) values ($1,$2,$3,$4) on conflict do nothing returning 1", [d.tenant_id, month, used, fee]);
      if (!r.rowCount) return false;
      const before = await Ledger.spendableBalance(q, d.tenant_id);
      if (fee > 0) {
        await q.query(`insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id, op, units, ref) values ($1, $2, $3, 'usage', null, 'reseller_fee', 1, $4)
          on conflict do nothing`, [d.tenant_id, -fee, `Reseller fee for ${month.slice(0, 7)} (${used.toLocaleString("en-GB")} credits of SMS)`, `reseller_fee:${month.slice(0, 7)}`]);
      }
      await audit(q, { action: "reseller.fee_charged", tenantId: d.tenant_id, targetType: "business", targetId: d.tenant_id,
        metadata: { by: "scheduled_job", field: "Credits", before: String(before), after: String(before - fee), short: before < fee, label: `Reseller fee for ${month.slice(0, 7)}` } });
      return true;
    }).catch((e: Error) => { console.error(JSON.stringify({ level: "error", msg: "reseller fee failed", error: e.message.slice(0, 200) })); return false; });
    if (charged) n++;
  }
  return n;
}

/** The console's Resellers page. */
export type ResellersConsole = {
  resellers: ResellerRow[]; tiers: FeeTier[];
  /** Customers per reseller (id → name and joined date), for the console's detail rows. */
  customers: { tenantId: string; resellerTenantId: string; name: string; joinedAt: Date; owed: number }[];
  /** Every active business, for the "make a reseller" and "add a customer" pickers. */
  businesses: { id: string; name: string }[];
};

/** Reads the console's Resellers page (super admin, business.manage_all checked here on the server). */
export async function resellersConsole(actor: Actor): Promise<ResellersConsole> {
  assertCan(actor, "business.manage_all");
  return withPlatform({ userId: actor.userId }, async (q) => {
    const resellers = await listResellers(q);
    const c = await q.query(`select tenant_id, reseller_tenant_id, display_name, joined_at, owed_credits from billing.reseller_customers order by joined_at desc limit 2000`);
    const businesses = (await listTenants(q)).filter((t) => t.status === "active").map((t) => ({ id: t.id, name: t.name }));
    return {
      resellers, tiers: await feeTiers(q), businesses,
      customers: c.rows.map((x) => ({ tenantId: x.tenant_id, resellerTenantId: x.reseller_tenant_id, name: x.display_name, joinedAt: x.joined_at, owed: x.owed_credits })),
    };
  });
}

/** A business's balance, for callers that already hold a transaction. */
export const balanceOf = Ledger.balance;
