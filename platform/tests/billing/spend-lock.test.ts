import { describe, it, expect, beforeAll } from "vitest";
import { Client } from "pg";
import * as Ledger from "@/platform/billing/ledger";
import { withPlatform, withSystem } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant } from "../../../tests/helpers/fixtures";

/**
 * Finding S-025: every charge checks the balance and writes its usage line under one per-business spend lock, so two
 * charges running at once (two products, or a product and the SMS gateway) can't both spend the same last credits.
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let t: string;
beforeAll(async () => {
  t = await makeTenant();
  await withPlatform(PLATFORM_ACTOR, (q) => q.query("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, 5, 'top-up', 'purchase')", [t]));
});

/** Checks the balance under the lock, waits, then spends `n` if it could: the shape every product's charge has. */
const spend = (n: number, wait: number) => withSystem(t, async (q) => {
  const have = await Ledger.spendableBalance(q, t);
  await sleep(wait);
  if (have < n) return false;
  await Ledger.addEntry(q, { tenantId: t, delta: -n, reason: "Test spend", kind: "usage", actorUserId: null, op: "ai", units: 1 });
  return true;
});

describe("the spend lock", () => {
  it("lets only one of two charges spend the last credits", async () => {
    const [x, y] = await Promise.all([spend(4, 300), (async () => { await sleep(50); return spend(4, 0); })()]);
    expect([x, y]).toEqual([true, false]);
    const left = await withPlatform(PLATFORM_ACTOR, (q) => Ledger.balance(q, t));
    expect(left).toBe(1);
  });

  it("is the same lock the SMS gateway takes when it checks the balance", async () => {
    const c = new Client({ connectionString: process.env.MIGRATION_DATABASE_URL });
    await c.connect();
    try {
      await c.query("begin");
      await c.query("select billing.sms_balance_ucr($1)", [t]);   // holds the business's spend lock until commit
      const started = Date.now();
      const other = spend(1, 0);
      await sleep(300);
      await c.query("commit");
      expect(await other).toBe(true);
      expect(Date.now() - started).toBeGreaterThanOrEqual(280);
    } finally { await c.end(); }
  });
});
