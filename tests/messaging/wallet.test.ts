import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { createHmac } from "node:crypto";
import * as M from "@/modules/messaging";
import * as C from "@/modules/admin/commands";
import * as W from "@/modules/billing/wallet";
import { setTopupGateways, topupGateway, type TopupGateway, type Verified } from "@/modules/billing/gateways";
import { ForbiddenError } from "@/modules/identity/errors";
import type { Actor } from "@/modules/identity/permissions";
import { withPlatform, withSystem, withTenant } from "@/shared/db/tenant";
import { asOwner, makeTenant, makeUser, PLATFORM_ACTOR } from "../helpers/fixtures";
import { codeFor } from "../helpers/authenticator";

/*
 * BetaSMS spec, phase 2: the wallet. Isolation and permissions first: a business never sees another's top-ups, only the
 * owner tops up, staff see the balance only. Then money: credits are fixed when the payment page opens and added once,
 * only when the partner confirms the exact amount; a promo is used once per business and within its cap; a referral
 * pays the referrer once; console credits need the person's own code, and large or repeated ones wait for a second
 * person who isn't the maker.
 */

const meta = { ip: "203.0.113.92", userAgent: "vitest wallet" };
const SMS = { prove: true, launch: true, run: false, sms: true };
const ok = <T>(r: M.Result<T> | C.Result): T => { if (!r.ok) throw new Error(r.error); return ("data" in r ? r.data : undefined) as T; };
let t: string, other: string;
let owner: Actor, mlead: Actor, otherOwner: Actor, admin: Actor, admin2: Actor;
const person = async (tenant: string, role: Actor["role"]): Promise<Actor> => ({ userId: await makeUser(tenant, role), tenantId: tenant, role, products: SMS });
const bal = async (tenant: string) => Number((await asOwner<{ b: number }>("select coalesce(sum(delta),0)::int b from billing.credit_ledger where tenant_id = $1", [tenant]))[0].b);

/** A stand-in partner: remembers what was opened and answers verify with whatever the test sets. */
const answers = new Map<string, Partial<Verified>>();
const opened: { reference: string; amountMinor: number; email: string }[] = [];
const fake: TopupGateway = {
  key: "paystack",
  async start(p) { opened.push(p); return `https://checkout.example.test/${p.reference}`; },
  async verify(reference) {
    const row = (await asOwner<{ amount_minor: string; currency: string }>("select amount_minor, currency from billing.topups where reference = $1", [reference]))[0];
    return { status: "pending", amountMinor: Number(row.amount_minor), currency: row.currency, reference, providerRef: "123", ...answers.get(reference) };
  },
  webhookReference(body, h) { return h.get("x-test-ok") === "1" ? String((JSON.parse(body) as { ref: string }).ref) : null; },
};
const startOk = async (a: Actor, amount: number, promoCode: string | null = null) => {
  const before = opened.length;
  ok(await M.startSmsTopup(a, meta, { gateway: "paystack", amount, promoCode }));
  return opened[before].reference;
};
const pay = (ref: string) => answers.set(ref, { status: "paid" });
/** Moves a top-up back in time (the guard trigger forbids it, so only this test helper, as the table owner, does). */
const age = (ref: string, interval: string) => {
  if (!/^pl_[0-9a-f]{24}$/.test(ref) || !/^\d+ (minutes|hours)$/.test(interval)) throw new Error("bad test input");
  return asOwner(`begin; alter table billing.topups disable trigger guard_topup;
    update billing.topups set created_at = now() - interval '${interval}' where reference = '${ref}';
    alter table billing.topups enable trigger guard_topup; commit;`);
};

beforeAll(async () => {
  setTopupGateways({ paystack: fake, flutterwave: null });
  t = await makeTenant(); other = await makeTenant();
  await asOwner("update identity.tenants set products = $2 where id = any($1)", [[t, other], JSON.stringify(SMS)]);
  owner = await person(t, "owner"); mlead = await person(t, "marketing_lead"); otherOwner = await person(other, "owner");
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  admin2 = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  // ₦5 a credit: ₦10,000 buys 2,000 credits.
  await asOwner("insert into messaging.credit_value(currency, minor_per_credit) values ('NGN', 500) on conflict (id) do update set currency = 'NGN', minor_per_credit = 500");
  await asOwner("update billing.wallet_settings set min_topup_minor = 100000, max_topup_minor = 500000000, referral_pct = 0, referral_cap_credits = 0, second_approval_over = 50000");
});
afterAll(async () => {
  setTopupGateways(undefined);
  await asOwner("update billing.wallet_settings set referral_pct = 0, referral_cap_credits = 0, second_approval_over = 50000");
});

describe("wallet: isolation and permissions first", () => {
  it("only the owner can top up; a marketing lead sees the balance and nothing of the money record", async () => {
    await expect(M.startSmsTopup(mlead, meta, { gateway: "paystack", amount: 10000 })).rejects.toThrow(ForbiddenError);
    await expect(M.walletCsv(mlead, meta, null, null)).rejects.toThrow(ForbiddenError);
    const w = await M.smsWallet(mlead);
    expect(w.owner).toBeNull();
    expect(w.history).toEqual([]);
    expect(typeof w.balance).toBe("number");
  });
  it("a business never sees another's top-ups, and can't apply another's reference", async () => {
    const ref = await startOk(owner, 10000);
    const seen = await withTenant({ tenantId: other, userId: otherOwner.userId, role: "owner" }, (q) => q.query("select * from billing.topups"));
    expect(seen.rows.map((r) => r.reference)).not.toContain(ref);
    pay(ref);
    expect((await M.confirmSmsTopup(otherOwner, ref)).ok).toBe(false);
    expect(await bal(other)).toBe(0);
  });
  it("the super admin can't top up a business's wallet through the business screens", async () => {
    await expect(M.startSmsTopup(admin, meta, { gateway: "paystack", amount: 10000 })).rejects.toThrow(ForbiddenError);
  });
  it("a business session can't read the promo list or console credit requests", async () => {
    await withPlatform(PLATFORM_ACTOR, (q) => q.query("insert into billing.promo_codes(code, label, kind, value, currency, created_by) values ('SECRET1', 'x', 'credits', 5, 'NGN', $1)", [PLATFORM_ACTOR.userId]));
    const r = await withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, async (q) =>
      [(await q.query("select * from billing.promo_codes")).rowCount, (await q.query("select * from billing.credit_requests")).rowCount, (await q.query("select * from billing.wallet_settings")).rowCount]);
    expect(r).toEqual([0, 0, 0]);
  });
});

describe("top-ups", () => {
  beforeEach(() => answers.clear());
  it("fixes the credits when the page opens and adds them once, from the return page or the webhook", async () => {
    const start = await bal(t);
    const ref = await startOk(owner, 10000);
    expect(opened.at(-1)).toMatchObject({ amountMinor: 1_000_000 });
    expect((await M.confirmSmsTopup(owner, ref))).toMatchObject({ ok: true, data: { status: "pending" } });
    expect(await bal(t)).toBe(start);
    pay(ref);
    expect(await M.confirmSmsTopup(owner, ref)).toMatchObject({ ok: true, data: { status: "paid", credits: 2000, fresh: true } });
    expect(await W.topupWebhook("paystack", JSON.stringify({ ref }), new Headers({ "x-test-ok": "1" }))).toBe("paid");
    expect(await M.confirmSmsTopup(owner, ref)).toMatchObject({ ok: true, data: { fresh: false } });
    expect(await bal(t)).toBe(start + 2000);
  });
  it("adds nothing when the partner reports a different amount", async () => {
    const start = await bal(t);
    const ref = await startOk(owner, 10000);
    answers.set(ref, { status: "paid", amountMinor: 100 });
    expect((await M.confirmSmsTopup(owner, ref))).toMatchObject({ ok: true, data: { status: "mismatch" } });
    // Set aside for a person to look at, once (S-256): a later "paid" with the right amount doesn't credit it either.
    pay(ref);
    expect((await M.confirmSmsTopup(owner, ref))).toMatchObject({ ok: true, data: { status: "mismatch" } });
    expect(await bal(t)).toBe(start);
  });
  it("marks a failed payment, and still credits it if the partner later says it was paid (late transfer, S-249)", async () => {
    const start = await bal(t);
    const ref = await startOk(owner, 10000);
    answers.set(ref, { status: "failed" });
    expect((await M.confirmSmsTopup(owner, ref))).toMatchObject({ ok: true, data: { status: "failed" } });
    expect(await bal(t)).toBe(start);
    pay(ref);
    expect((await M.confirmSmsTopup(owner, ref))).toMatchObject({ ok: true, data: { status: "paid", credits: 2000 } });
    expect(await bal(t)).toBe(start + 2000);
  });
  it("a business can't mark its own top-up paid, even with the app role (S-250)", async () => {
    const ref = await startOk(owner, 10000);
    await withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query("update billing.topups set status = 'paid', paid_at = now() where reference = $1", [ref])).catch(() => null);
    expect((await asOwner<{ status: string }>("select status from billing.topups where reference = $1", [ref]))[0].status).toBe("pending");
    // And the referral reward wants the ledger's proof that the money arrived.
    const id = (await asOwner<{ id: string }>("select id from billing.topups where reference = $1", [ref]))[0].id;
    const r = await withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query<{ n: number }>("select billing.reward_referral($1, $2) n", [t, id]));
    expect(r.rows[0].n).toBe(0);
  });
  it("ignores a webhook whose signature doesn't check", async () => {
    const ref = await startOk(owner, 10000);
    pay(ref);
    expect(await W.topupWebhook("paystack", JSON.stringify({ ref }), new Headers())).toBe("bad_signature");
  });
  it("refuses amounts outside the limits and a top-up with no partner connected", async () => {
    expect(await M.startSmsTopup(owner, meta, { gateway: "paystack", amount: 500 })).toMatchObject({ ok: false, field: "amount" });
    expect(await M.startSmsTopup(owner, meta, { gateway: "paystack", amount: 10_000_000 })).toMatchObject({ ok: false, field: "amount" });
    expect(await M.startSmsTopup(owner, meta, { gateway: "flutterwave", amount: 10000 })).toMatchObject({ ok: false, field: "gateway" });
    expect(await M.startSmsTopup(owner, meta, { gateway: "paystack", amount: 100.5 })).toMatchObject({ ok: false });
  });
  it("a finished top-up can't be changed, even by the app role", async () => {
    const ref = await startOk(owner, 10000);
    pay(ref);
    ok(await M.confirmSmsTopup(owner, ref));
    await withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query("update billing.topups set status = 'pending', paid_at = null where reference = $1", [ref])).catch(() => null);
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query("update billing.topups set credits = 999999 where reference = $1", [ref])))
      .rejects.toThrow();
    // Even the system, which may record how a top-up ended, can't reopen a paid one.
    await expect(withSystem(t, (q) => q.query("update billing.topups set status = 'pending', paid_at = null where reference = $1", [ref]))).rejects.toThrow(/finished top-up/);
    expect((await asOwner<{ status: string }>("select status from billing.topups where reference = $1", [ref]))[0].status).toBe("paid");
  });
  it("expires pages left open over three days, after one last check with the partner", async () => {
    const ref = await startOk(owner, 10000);
    await age(ref, "73 hours");
    expect(await W.expireTopups()).toBeGreaterThanOrEqual(1);
    expect((await asOwner<{ status: string }>("select status from billing.topups where reference = $1", [ref]))[0].status).toBe("expired");
  });
  it("the scheduled recheck credits a top-up whose webhook was lost", async () => {
    const start = await bal(t);
    const ref = await startOk(owner, 10000);
    await age(ref, "5 minutes");
    pay(ref);
    expect((await W.recheckTopups(50)).paid).toBeGreaterThanOrEqual(1);
    expect(await bal(t)).toBe(start + 2000);
  });
});

describe("promo codes", () => {
  beforeAll(async () => {
    ok(await C.createPromo(admin, meta, { authCode: await codeFor(admin.userId), code: "WELCOME10", label: "Welcome", kind: "percent", value: 10, currency: "NGN", minAmountMinor: 0, maxUses: null, auto: false, startsAt: new Date(Date.now() - 1000), endsAt: null }));
    ok(await C.createPromo(admin, meta, { authCode: await codeFor(admin.userId), code: "ONLYONE", label: "Only one", kind: "credits", value: 50, currency: "NGN", minAmountMinor: 0, maxUses: 1, auto: false, startsAt: new Date(Date.now() - 1000), endsAt: null }));
  });
  beforeEach(() => answers.clear());
  it("refuses promo management to anyone but platform staff", async () => {
    await expect(C.createPromo(owner, meta, { code: "MINE", label: "x", kind: "credits", value: 1, currency: "NGN", minAmountMinor: 0, maxUses: null, auto: false, startsAt: new Date(), endsAt: null })).rejects.toThrow(ForbiddenError);
  });
  it("adds the bonus once the money arrives, and only once per business (rule III)", async () => {
    const start = await bal(t);
    expect(await M.previewSmsTopup(owner, meta, { gateway: "paystack", amount: 10000, promoCode: "welcome10" })).toMatchObject({ ok: true, data: { credits: 2000, bonus: 200 } });
    const a = await startOk(owner, 10000, "WELCOME10");
    const b = await startOk(owner, 10000, "WELCOME10"); // started before the first was paid
    pay(a); pay(b);
    expect(await M.confirmSmsTopup(owner, a)).toMatchObject({ data: { bonus: 200 } });
    expect(await M.confirmSmsTopup(owner, b)).toMatchObject({ data: { bonus: 0 } });
    expect(await bal(t)).toBe(start + 4200);
    expect(await M.startSmsTopup(owner, meta, { gateway: "paystack", amount: 10000, promoCode: "WELCOME10" })).toMatchObject({ ok: false, field: "promoCode" });
  });
  it("stops at the total cap", async () => {
    const a = await startOk(owner, 10000, "ONLYONE");
    const b = await startOk(otherOwner, 10000, "ONLYONE");
    pay(a); pay(b);
    expect(await M.confirmSmsTopup(owner, a)).toMatchObject({ data: { bonus: 50 } });
    expect(await M.confirmSmsTopup(otherOwner, b)).toMatchObject({ data: { bonus: 0 } });
  });
  it("applies an automatic promo without a code, and a switched-off promo never", async () => {
    ok(await C.createPromo(admin, meta, { authCode: await codeFor(admin.userId), code: null, label: "December", kind: "credits", value: 77, currency: "NGN", minAmountMinor: 2_000_000, maxUses: null, auto: true, startsAt: new Date(Date.now() - 1000), endsAt: null }));
    expect(await M.previewSmsTopup(otherOwner, meta, { gateway: "paystack", amount: 10000 })).toMatchObject({ data: { bonus: 0 } }); // under its minimum
    const ref = await startOk(otherOwner, 30000);
    pay(ref);
    expect(await M.confirmSmsTopup(otherOwner, ref)).toMatchObject({ data: { bonus: 77 } });
    const id = (await asOwner<{ id: string }>("select id from billing.promo_codes where code = 'WELCOME10'"))[0].id;
    ok(await C.setPromoActive(admin, meta, { id, active: false }));
    expect(await M.previewSmsTopup(otherOwner, meta, { gateway: "paystack", amount: 10000, promoCode: "WELCOME10" })).toMatchObject({ ok: false, field: "promoCode" });
  });
});

describe("referrals", () => {
  beforeEach(() => answers.clear());
  it("pays the referrer once, after the referred business's first paid top-up, within the cap", async () => {
    await asOwner("update billing.wallet_settings set referral_pct = 10, referral_cap_credits = 150");
    const code = (await M.smsWallet(owner)).owner!.referral.code;
    const joiner = await makeTenant();
    await asOwner("update identity.tenants set products = $2 where id = $1", [joiner, JSON.stringify(SMS)]);
    const jo = await person(joiner, "owner");
    expect(await withTenant({ tenantId: joiner, userId: jo.userId, role: "owner" }, (q) => W.recordReferral(q, joiner, code.toLowerCase()))).toBe(true);
    const start = await bal(t);
    const r1 = await startOk(jo, 10000); pay(r1); ok(await M.confirmSmsTopup(jo, r1));
    const r2 = await startOk(jo, 10000); pay(r2); ok(await M.confirmSmsTopup(jo, r2));
    expect(await bal(t)).toBe(start + 150); // 10% of 2,000 = 200, capped at 150, once
    expect((await M.smsWallet(owner)).owner!.referral).toMatchObject({ joined: 1, rewarded: 1, credits: 150 });
  });
  it("ignores the business's own code and unknown codes", async () => {
    const code = (await M.smsWallet(owner)).owner!.referral.code;
    expect(await withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => W.recordReferral(q, t, code))).toBe(false);
    expect(await withTenant({ tenantId: other, userId: otherOwner.userId, role: "owner" }, (q) => W.recordReferral(q, other, "ZZZZZZZZ"))).toBe(false);
  });
  it("a business can't pay itself a reward or claim a promo for another business", async () => {
    await expect(withTenant({ tenantId: other, userId: otherOwner.userId, role: "owner" }, (q) => q.query("select billing.reward_referral($1, gen_random_uuid())", [t]))).rejects.toThrow(/not your business/);
    await expect(withTenant({ tenantId: other, userId: otherOwner.userId, role: "owner" }, (q) => q.query("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, 5, 'x', 'promo')", [t]))).rejects.toThrow();
  });
});

describe("console credits: a code every time, a second person for large or repeated ones", () => {
  let fresh: string;
  beforeAll(async () => { fresh = await makeTenant("Maker Checker Ltd"); });
  it("needs the person's own authenticator code", async () => {
    expect(await C.adjustCredits(admin, meta, { tenantId: fresh, kind: "add", amount: 100, reason: "Bank transfer" })).toMatchObject({ ok: false });
    expect(await C.adjustCredits(admin, meta, { tenantId: fresh, kind: "add", amount: 100, reason: "Bank transfer", code: "000000" })).toMatchObject({ ok: false });
    expect(await bal(fresh)).toBe(0);
    expect(await C.adjustCredits(admin, meta, { tenantId: fresh, kind: "add", amount: 100, reason: "Bank transfer", code: await codeFor(admin.userId) })).toMatchObject({ ok: true });
    expect(await bal(fresh)).toBe(100);
  });
  it("a second credit to the same business within a day waits, and the maker can't approve it", async () => {
    const r = await C.adjustCredits(admin, meta, { tenantId: fresh, kind: "add", amount: 100, reason: "Second transfer", code: await codeFor(admin.userId) });
    expect(r).toMatchObject({ ok: true, data: { pending: expect.any(String) } });
    expect(await bal(fresh)).toBe(100);
    const id = (r as unknown as { data: { pending: string } }).data.pending;
    expect(await C.decideCreditRequest(admin, meta, { id, decision: "approve", code: await codeFor(admin.userId) })).toMatchObject({ ok: false });
    expect(await C.decideCreditRequest(admin2, meta, { id, decision: "approve", code: "123" })).toMatchObject({ ok: false });
    expect(await C.decideCreditRequest(admin2, meta, { id, decision: "approve", code: await codeFor(admin2.userId) })).toMatchObject({ ok: true });
    expect(await bal(fresh)).toBe(200);
    expect(await C.decideCreditRequest(admin2, meta, { id, decision: "approve", code: await codeFor(admin2.userId) })).toMatchObject({ ok: false });
    const a = await asOwner<{ actor_user_id: string }>("select actor_user_id from platform.audit_log where action = 'credits.added' and tenant_id = $1 order by id desc limit 1", [fresh]);
    expect(a[0].actor_user_id).toBe(admin2.userId);
  });
  it("a large credit waits too; the maker can cancel their own and nobody else can", async () => {
    const other2 = await makeTenant("Big Credit Ltd");
    const r = await C.adjustCredits(admin, meta, { tenantId: other2, kind: "promo", amount: 60000, reason: "Launch deal", typed: "Big Credit Ltd", code: await codeFor(admin.userId) });
    const id = (r as unknown as { data: { pending: string } }).data.pending;
    expect(id).toBeTruthy();
    expect(await C.decideCreditRequest(admin2, meta, { id, decision: "cancel" })).toMatchObject({ ok: false });
    expect(await C.decideCreditRequest(admin, meta, { id, decision: "cancel" })).toMatchObject({ ok: true });
    expect(await bal(other2)).toBe(0);
    expect(await C.reverseCredits(admin, meta, { tenantId: other2, entryId: "" })).toMatchObject({ ok: false });
  });
  it("the database refuses a request approved by its own maker", async () => {
    await expect(withPlatform({ userId: admin.userId }, async (q) => {
      const id = await W.requestCredit(q, { tenantId: fresh, kind: "add", amount: 5, reason: "Direct", whySecond: "large", maker: admin.userId });
      await q.query("update billing.credit_requests set status = 'approved', checker = $2, decided_at = now() where id = $1", [id, admin.userId]);
    })).rejects.toThrow();
  });
});

describe("payment partner adapters", () => {
  afterAll(() => { setTopupGateways({ paystack: fake, flutterwave: null }); delete process.env.PAYSTACK_SECRET_KEY; delete process.env.FLUTTERWAVE_SECRET_KEY; delete process.env.FLUTTERWAVE_WEBHOOK_HASH; });
  it("checks Paystack's HMAC-SHA512 signature and Flutterwave's secret hash on the raw body, and refuses live keys", () => {
    setTopupGateways(undefined);
    process.env.PAYSTACK_SECRET_KEY = "sk_test_abc";
    const body = JSON.stringify({ event: "charge.success", data: { reference: "pl_0123456789abcdef01234567" } });
    const p = topupGateway("paystack")!;
    expect(p.webhookReference(body, new Headers({ "x-paystack-signature": createHmac("sha512", "sk_test_abc").update(body).digest("hex") }))).toBe("pl_0123456789abcdef01234567");
    expect(p.webhookReference(body + " ", new Headers({ "x-paystack-signature": createHmac("sha512", "sk_test_abc").update(body).digest("hex") }))).toBeNull();
    process.env.FLUTTERWAVE_SECRET_KEY = "FLWSECK_TEST-abc";
    process.env.FLUTTERWAVE_WEBHOOK_HASH = "hash-1";
    const f = topupGateway("flutterwave")!;
    const fb = JSON.stringify({ event: "charge.completed", data: { tx_ref: "pl_0123456789abcdef01234567" } });
    expect(f.webhookReference(fb, new Headers({ "verif-hash": "hash-1" }))).toBe("pl_0123456789abcdef01234567");
    expect(f.webhookReference(fb, new Headers({ "verif-hash": "hash-2" }))).toBeNull();
    process.env.PAYSTACK_SECRET_KEY = "sk_live_abc";
    expect(() => topupGateway("paystack")).toThrow(/test key/);
  });
});

describe("wallet history", () => {
  it("pages the owner's history and downloads it as CSV, audited, with formulas defused", async () => {
    await withSystem(t, (q) => q.query("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, 1, '=HYPERLINK(1)', 'adjustment')", [t]));
    const w = await M.smsWallet(owner);
    expect(w.history.length).toBeGreaterThan(0);
    const csv = await M.walletCsv(owner, meta, null, null);
    expect(csv.split("\r\n")[0]).toBe("Date,Credits,Type,Details");
    expect(csv).toContain("\"'=HYPERLINK(1)\"");
    expect((await asOwner("select 1 from platform.audit_log where action = 'wallet.history_exported' and tenant_id = $1", [t])).length).toBe(1);
  });
});
