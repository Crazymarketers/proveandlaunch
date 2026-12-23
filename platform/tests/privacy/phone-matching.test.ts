/**
 * Opt-outs no longer block the same 10 digits in another country.
 *
 * Why this file exists: until migration 0084 the shared opt-out list kept only SHA-256("phone:<last 10 digits>"), so a
 * STOP from +44 20 7946 0958 also blocked +1 207 946 0958 in another country, and the reverse. These tests pin the new
 * rule (an entry is skipped only when both sides have a + country code and the codes differ) and the safety rules
 * around it: every opt-out recorded before the change, every number typed without its country code, and the same
 * number written two ways in one country are still honoured; and nobody can plant a row that stops a real opt-out.
 * Blocking someone by mistake is a nuisance; texting someone who said STOP is a breach, so the tests lean that way.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as P from "@/platform/privacy";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { callingCode, hashSubject, phoneSubject } from "@/platform/privacy/subject";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser } from "../../../tests/helpers/fixtures";

const meta = { ip: "203.0.113.84", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);

// Fictional numbers that share their last 10 digits across two countries (UK 020 7946 0958 and US 207 946 0958).
const UK = "+44 20 7946 0958";
const US = "+1 207 946 0958";
const NO_CODE = "207-946-0958";

let a: string, b: string;
let ownerA: Actor, ownerB: Actor, admin: Actor;
const inA = <T>(fn: Parameters<typeof withTenant<T>>[1]) => withTenant({ tenantId: a, userId: ownerA.userId, role: "owner" }, fn);
const inB = <T>(fn: Parameters<typeof withTenant<T>>[1]) => withTenant({ tenantId: b, userId: ownerB.userId, role: "owner" }, fn);
const clear = () => asOwner("delete from privacy.opt_outs");

beforeAll(async () => {
  a = await makeTenant(`Phone Alpha ${randomUUID().slice(0, 4)}`);
  b = await makeTenant(`Phone Beta ${randomUUID().slice(0, 4)}`);
  ownerA = { userId: await makeUser(a, "owner"), tenantId: a, role: "owner" };
  ownerB = { userId: await makeUser(b, "owner"), tenantId: b, role: "owner" };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
});
afterAll(clear);

describe("reading a phone number", () => {
  it("knows the country only when the number starts with + and a country code", () => {
    expect(callingCode(UK)).toBe("44");
    expect(callingCode("  +1 (207) 946-0958 ")).toBe("1");
    expect(callingCode("+7 495 123 4567")).toBe("7");
    expect(callingCode("+234 803 123 4567")).toBe("234");
    expect(callingCode("+44 (0)20 7946 0958")).toBe("44");
    expect(callingCode(NO_CODE)).toBeNull();
    expect(callingCode("0044 20 7946 0958")).toBeNull(); // 00 means "international" only in some countries
    expect(callingCode("+0 207 946 0958")).toBeNull(); // no country code starts with 0
    expect(callingCode("+1234567")).toBeNull(); // too short to be a whole number
    expect(callingCode("+1234567890123456")).toBeNull(); // longer than E.164 allows
  });

  it("keeps the last-10 fingerprint every other module already stores, plus the country", () => {
    const uk = phoneSubject(UK), us = phoneSubject(US), bare = phoneSubject(NO_CODE);
    expect(uk.exact).not.toBe(us.exact);
    expect(uk.loose).toBe(us.loose);
    expect(uk.loose).toBe(hashSubject("phone", UK));
    expect([uk.cc, us.cc, bare.cc]).toEqual(["44", "1", null]);
    expect(bare.exact).toBeNull();
    expect(phoneSubject("+44 (0)20 7946 0958").exact).toBe(uk.exact);
  });
});

describe("a STOP in one country doesn't block the same digits in another", () => {
  it("blocks the person who opted out and lets the other country's number through", async () => {
    await clear();
    expect(await inA((q) => P.recordOptOut(q, { phone: UK, note: "Replied STOP" }))).toBe(1);
    expect(await inB((q) => P.isOptedOut(q, { phone: UK }))).toBe(true);
    expect(await inB((q) => P.isOptedOut(q, { phone: "+442079460958" }))).toBe(true);
    expect(await inB((q) => P.isOptedOut(q, { phone: US }))).toBe(false);
  });

  it("checks a whole upload the same way", async () => {
    await clear();
    await inA((q) => P.recordOptOut(q, { phone: US }));
    const hit = await inB((q) => P.optedOutPeople(q, [{ phone: UK }, { phone: US }, { email: "nobody@phone.example" }, { phone: "+12079460958" }]));
    expect([...hit].sort()).toEqual([1, 3]);
  });

  it("lets both numbers be on the list at once", async () => {
    await clear();
    expect(await inA((q) => P.recordOptOut(q, { phone: UK }))).toBe(1);
    expect(await inA((q) => P.recordOptOut(q, { phone: US }))).toBe(1);
    expect(await inA((q) => P.recordOptOut(q, { phone: "+1 207 946 0958" }))).toBe(0); // already there
    expect((await db("select 1 from privacy.opt_outs where kind = 'phone'")).length).toBe(2);
  });
});

describe("every old opt-out is still honoured", () => {
  it("an entry stored before the change (last 10 digits only) still blocks every number ending in them", async () => {
    await clear();
    // Exactly what migration 0016's record_opt_out wrote, and what 0084 marks as a last-10 entry.
    await inA((q) => q.query("select privacy.record_opt_out('phone', $1, '••• 0958', 'old entry')", [hashSubject("phone", UK)]));
    expect(await inB((q) => P.isOptedOut(q, { phone: UK }))).toBe(true);
    expect(await inB((q) => P.isOptedOut(q, { phone: US }))).toBe(true);
    expect(await inB((q) => P.isOptedOut(q, { phone: NO_CODE }))).toBe(true);
    expect([...(await inB((q) => P.optedOutPeople(q, [{ phone: US }])))]).toEqual([0]);
  });

  it("an old entry seen again with its full number gets a full-number entry too, and stays", async () => {
    await clear();
    await inA((q) => q.query("select privacy.record_opt_out('phone', $1, '••• 0958', 'old entry')", [hashSubject("phone", UK)]));
    expect(await inA((q) => P.recordOptOut(q, { phone: UK }))).toBe(0); // already blocked, so not a new opt-out
    const rows = await db<{ cc: string | null }>("select country_code cc from privacy.opt_outs where kind = 'phone' order by country_code nulls first");
    expect(rows.map((r) => r.cc)).toEqual([null, "44"]);
  });

  it("a number typed without its country code is checked on the last 10 digits, so it's never missed", async () => {
    await clear();
    await inA((q) => P.recordOptOut(q, { phone: UK }));
    expect(await inB((q) => P.isOptedOut(q, { phone: NO_CODE }))).toBe(true);
  });

  it("an opt-out typed without its country code blocks on the last 10 digits", async () => {
    await clear();
    await inA((q) => P.recordOptOut(q, { phone: NO_CODE }));
    expect(await inB((q) => P.isOptedOut(q, { phone: UK }))).toBe(true);
    expect(await inB((q) => P.isOptedOut(q, { phone: US }))).toBe(true);
  });

  it("modules that kept only the last-10 fingerprint still see full-number opt-outs", async () => {
    await clear();
    await inA((q) => P.recordOptOut(q, { phone: UK }));
    expect(await inB((q) => P.isOptedOutHashed(q, [hashSubject("phone", UK)]))).toBe(true);
    expect([...(await db<{ h: string }>("select privacy.opted_out($1::text[]) h", [[hashSubject("phone", US)]]))].length).toBe(1);
  });
});

describe("the console, and rows nobody can abuse", () => {
  it("the super admin's entry with a country code blocks only that number", async () => {
    await clear();
    expect(await P.addOptOut(admin, meta, { value: US, note: "Asked by phone" })).toMatchObject({ ok: true });
    expect(await P.addOptOut(admin, meta, { value: US, note: "" })).toMatchObject({ ok: false });
    expect(await inB((q) => P.isOptedOut(q, { phone: US }))).toBe(true);
    expect(await inB((q) => P.isOptedOut(q, { phone: UK }))).toBe(false);
  });

  it("the same number written two ways in one country still matches", async () => {
    await clear();
    await inA((q) => P.recordOptOut(q, { phone: "+52 1 55 1234 5678" }));
    expect(await inB((q) => P.isOptedOut(q, { phone: "+52 55 1234 5678" }))).toBe(true);
    await clear();
    await inA((q) => P.recordOptOut(q, { phone: "+44 (0)20 7946 0958" }));
    expect(await inB((q) => P.isOptedOut(q, { phone: "+44 020 7946 0958" }))).toBe(true);
  });

  it("a last-10 entry can't be narrowed to one country", async () => {
    await clear();
    const s = phoneSubject(UK);
    await inA((q) => q.query("select privacy.record_opt_out_subject('phone', $1, $1, '44', 'x', '')", [s.loose]));
    expect((await db<{ cc: string | null }>("select country_code cc from privacy.opt_outs"))[0].cc).toBeNull();
    expect(await inB((q) => P.isOptedOut(q, { phone: US }))).toBe(true);
    await expect(inA((q) => q.query("select privacy.record_opt_out_subject('phone', $1, null, '44', 'x', '')", [s.exact]))).rejects.toThrow();
  });

  it("a row planted under someone's last-10 fingerprint can't stop their opt-out from blocking", async () => {
    await clear();
    const s = phoneSubject(US);
    // Business A plants a "full-number" row whose identity is the US person's last-10 fingerprint, with junk around it.
    await inA((q) => q.query("select privacy.record_opt_out_subject('phone', $1, $2, '44', 'x', '')", [s.loose, "f".repeat(64)]));
    // The US person later opts out without a country code; the collision widens the planted row.
    await inB((q) => P.recordOptOut(q, { phone: NO_CODE }));
    expect(await inB((q) => P.isOptedOut(q, { phone: NO_CODE }))).toBe(true);
    expect(await inB((q) => P.isOptedOut(q, { phone: US }))).toBe(true);
    expect(await inB((q) => P.isOptedOut(q, { phone: UK }))).toBe(true);
  });

  it("a row planted under someone's full-number fingerprint can't narrow their opt-out", async () => {
    await clear();
    const s = phoneSubject(US);
    // Planted with the US person's full-number identity but the wrong last 10 digits and country.
    await inA((q) => q.query("select privacy.record_opt_out_subject('phone', $1, $2, '44', 'x', '')", [s.exact, "e".repeat(64)]));
    await inB((q) => P.recordOptOut(q, { phone: US }));
    expect(await inB((q) => P.isOptedOut(q, { phone: US }))).toBe(true);
    expect(await inB((q) => P.isOptedOut(q, { phone: NO_CODE }))).toBe(true);
  });

  it("a row planted with the right fingerprints but the wrong country is widened when the person opts out", async () => {
    await clear();
    const s = phoneSubject(US);
    await inA((q) => q.query("select privacy.record_opt_out_subject('phone', $1, $2, '44', 'x', '')", [s.exact, s.loose]));
    await inB((q) => P.recordOptOut(q, { phone: US }));
    expect((await db<{ cc: string | null }>("select country_code cc from privacy.opt_outs"))[0].cc).toBeNull();
    expect(await inB((q) => P.isOptedOut(q, { phone: "+1 207 946 0958" }))).toBe(true);
  });

  it("a business still can't read or change the list directly", async () => {
    await clear();
    await inA((q) => P.recordOptOut(q, { phone: UK }));
    expect((await inA((q) => q.query("select * from privacy.opt_outs"))).rowCount).toBe(0);
    await expect(inA((q) => q.query("update privacy.opt_outs set country_code = '1'"))).rejects.toThrow();
    await expect(inA((q) => q.query("select privacy.put_opt_out(null, 'phone', $1, $1, null, 'x', 'business', '', null)", ["a".repeat(64)]))).rejects.toThrow(/permission/);
    await expect(inA((q) => q.query("select privacy.staff_opt_out('email', $1, null, null, 'x', 'console', '')", ["a".repeat(64)]))).rejects.toThrow(/platform staff/);
  });
});
