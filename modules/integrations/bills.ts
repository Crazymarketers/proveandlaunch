/**
 * Airtime and bills through whichever bills providers are switched on (BetaSMS spec phase 5c). Calls go through the
 * runtime (rate limits, retries, breaker, call log). Outside production with no provider on, the demo adapter takes
 * them; in production with none on, BillsUnavailable says so honestly.
 *
 * Unlike texts and emails there is no failover: each order is pinned to one provider before its first purchase call
 * (pickBillProvider) and is only ever bought from or checked with that provider (checkBill), so nobody is paid twice.
 *
 * The provider key comes back to the caller but is never shown to a business: only the console names providers.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";
import { getAdapter, listAdapters, mockFor, resolve, servesTenant } from "./catalog";
import { ProviderError, runProviderJob } from "./runtime";
import type { BillKind, BillPurchase, BillState } from "./ports";

/** No bills provider can serve this business right now: try again later. */
export class BillsUnavailable extends Error {
  constructor() { super("Airtime and bills aren’t available right now. Try again later."); }
}
/** The provider refused this purchase or account for good. */
export class BillRefused extends Error {}

/** The demo adapter's key on our records. */
export const BILLS_DEMO = "mock";

async function ctxOf(q: Queryable): Promise<{ tenantId: string | null; userId: string | null }> {
  const r = (await q.query<{ t: string | null; u: string | null }>("select app.current_tenant() t, app.current_user_id() u")).rows[0];
  return { tenantId: r?.t ?? null, userId: r?.u ?? null };
}

function providersFor(tenantId: string | null): string[] {
  return listAdapters().filter((d) => d.ports.bills && resolve("bills", d.key) && servesTenant(d.key, tenantId)).map((d) => d.key);
}

const demo = () => process.env.NODE_ENV !== "production";
const signal = () => new AbortController().signal;

/**
 * The provider a new order is pinned to: the first live one (the demo outside production when none is). Null when none
 * can take it now. The job records it on the order before the first purchase call, and the order is never bought
 * from any other provider (S-316).
 */
export async function pickBillProvider(q: Queryable): Promise<string | null> {
  const keys = providersFor((await ctxOf(q)).tenantId);
  return keys[0] ?? (demo() ? BILLS_DEMO : null);
}

/** Whether airtime and bills can be bought for the business in this transaction (a live provider, or demo mode outside production). */
export async function billsOn(q: Queryable): Promise<boolean> {
  return providersFor((await ctxOf(q)).tenantId).length > 0 || demo();
}

/** The customer's name for a meter or smartcard number, from the first live provider. BillRefused when it isn't known. */
export async function verifyBillAccount(q: Queryable, a: { kind: BillKind; biller: string; account: string }): Promise<{ customerName: string | null }> {
  const ctx = await ctxOf(q);
  const keys = providersFor(ctx.tenantId);
  try {
    if (!keys.length) {
      if (!demo()) throw new BillsUnavailable();
      return (await mockFor("bills").verifyAccount(a, { signal: signal() })).value;
    }
    for (const key of keys) {
      const p = resolve("bills", key)!;
      try { return (await runProviderJob(key, ctx, "verifyAccount", { kind: a.kind }, (s) => p.verifyAccount(a, { signal: s }))).value; }
      catch (e) { if (!(e instanceof ProviderError) || e.kind === "bad_request") throw e; }
    }
  } catch (e) { if (e instanceof ProviderError && e.kind === "bad_request") throw new BillRefused(e.message); throw e; }
  throw new BillsUnavailable();
}

/** What happened to one purchase attempt: the provider's answer, its refusal, or "unclear" when it may or may not have gone through. */
export type BuyOutcome = { result: BillState } | { refused: string } | { unclear: true };

/**
 * Makes one purchase on the provider the order is pinned to, in a single call (no automatic retry, S-317: a retried
 * purchase that went through can come back as a "duplicate" refusal). A refusal is the provider's; anything else is
 * "unclear" and must be checked with the same provider. BillsUnavailable when that provider can't be used now
 * (nothing was tried, so the order can wait).
 */
export async function buyBill(q: Queryable, via: string, p: BillPurchase): Promise<BuyOutcome> {
  const once = async (fn: () => Promise<BillState>): Promise<BuyOutcome> => {
    try { return { result: await fn() }; }
    catch (e) {
      if (!(e instanceof ProviderError)) throw e;
      return e.kind === "bad_request" ? { refused: e.message } : { unclear: true };
    }
  };
  if (via === BILLS_DEMO) {
    if (!demo()) throw new BillsUnavailable();
    return once(async () => (await mockFor("bills").buy(p, { signal: signal() })).value);
  }
  const ctx = await ctxOf(q);
  const a = resolve("bills", via);
  if (!a || !servesTenant(via, ctx.tenantId)) throw new BillsUnavailable();
  const cents = getAdapter(via)?.creditCents ?? 0;
  // Never the account number in the call log: only the kind and biller.
  return once(async () => (await runProviderJob(via, ctx, "buy", { kind: p.kind, biller: p.biller }, (s) => a.buy(p, { signal: s }),
    (x) => ({ credits: 0, costCents: x.units * cents }), { limits: { maxAttempts: 1 } })).value);
}

/** Asks the provider that took a purchase how it went. Null when that provider can't be asked now. */
export async function checkBill(q: Queryable, via: string, ref: string): Promise<BillState | null> {
  if (via === BILLS_DEMO) return (await mockFor("bills").checkOrder(ref, { signal: signal() })).value;
  const a = resolve("bills", via);
  if (!a) return null;
  try { return (await runProviderJob(via, await ctxOf(q), "checkOrder", {}, (s) => a.checkOrder(ref, { signal: s }))).value; }
  catch (e) { if (e instanceof ProviderError) return null; throw e; }
}
