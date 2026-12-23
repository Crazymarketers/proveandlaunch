import { describe, it, expect, beforeAll } from "vitest";
import * as M from "@/products/messaging/messaging";
import type { Actor } from "@/platform/identity/permissions";
import { ForbiddenError } from "@/platform/identity/errors";
import { withPlatform } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/*
 * The prices behind the Send SMS page's live estimate (owner, 22 Dec 2026). Isolation first: a business sees its own
 * prices, never another business's own deal; someone without SMS sending can't read them at all.
 */
const SMS = { prove: false, launch: true, run: false, sms: true };
const db = (sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, (q) => q.query(sql, args));
let a: Actor, b: Actor, rep: Actor;

beforeAll(async () => {
  const ta = await makeTenant("Prices A"), tb = await makeTenant("Prices B");
  await asOwner("update identity.tenants set products = $2 where id = any($1)", [[ta, tb], JSON.stringify(SMS)]);
  a = { userId: await makeUser(ta, "owner"), tenantId: ta, role: "owner", products: SMS };
  b = { userId: await makeUser(tb, "owner"), tenantId: tb, role: "owner", products: SMS };
  rep = { userId: await makeUser(ta, "sales"), tenantId: ta, role: "sales", products: { ...SMS, sms: false } };
  await db("insert into messaging.rate_cards(tenant_id, country, network, class, price_ucr) values ($1, 'NG', 'mtn', 'marketing', 1234567)", [ta]);
});

describe("Send SMS prices", () => {
  it("are the business's own: another business's deal never shows", async () => {
    expect((await M.mySendPrices(a)).marketing.mtn).toBe(1_234_567);
    expect((await M.mySendPrices(b)).marketing.mtn).not.toBe(1_234_567);
  });
  it("need SMS sending", async () => {
    await expect(M.mySendPrices(rep)).rejects.toThrow(ForbiddenError);
  });
  it("cover every network the page lists, for both kinds of message", async () => {
    const p = await M.mySendPrices(a);
    for (const k of M.SEND_NETWORKS) { expect(k in p.marketing).toBe(true); expect(k in p.transactional).toBe(true); }
  });
});
