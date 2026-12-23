import { describe, it, expect, beforeAll } from "vitest";
import * as M from "@/products/messaging/messaging";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/*
 * Migration 0122 (finding S-373; owner, 21 Dec 2026). Isolation and permission first: kept proof of deleted numbers is
 * read only by its own business's owner, never written by a business, and the scheduled functions refuse everyone
 * else. Then the behaviour: removing a number or purging its group keeps the proof for four years, Proof of consent
 * still finds it, the six-month storage notice goes once, and proof past four years is removed.
 */

const meta = { ip: "203.0.113.122", userAgent: "vitest consent kept" };
const SMS = { prove: true, launch: true, run: false, sms: true };
const ok = <T>(r: M.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
let t: string, other: string;
let owner: Actor, member: Actor, otherOwner: Actor;
let g: string;

const kept = (tenant: string) => asOwner<{ msisdn: string; group_name: string; consent_how: string | null; charge_from: Date | null; keep_until: Date; deleted_at: Date }>(
  "select msisdn::text, group_name, consent_how, charge_from, keep_until, deleted_at from messaging.consent_records where tenant_id = $1 order by id", [tenant]);

beforeAll(async () => {
  t = await makeTenant(); other = await makeTenant();
  await asOwner("update identity.tenants set products = $2 where id = any($1)", [[t, other], JSON.stringify(SMS)]);
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner", products: SMS };
  member = { userId: await makeUser(t, "marketing_lead"), tenantId: t, role: "marketing_lead", products: SMS };
  otherOwner = { userId: await makeUser(other, "owner"), tenantId: other, role: "owner", products: SMS };
  g = ok(await M.createContactGroup(owner, meta, { name: "Till sign-ups", consentSource: "Signed up at the till" })).id;
  ok(await M.addGroupNumbers(owner, meta, { groupId: g, numbers: ["08037221001", "08037221002", "08037221003"], consent: true, consentHow: "in_store",
    consentWords: "Yes, text me offers." }));
});

describe("kept proof: isolation and permissions first", () => {
  beforeAll(async () => {
    ok(await M.removeGroupNumbers(owner, meta, { groupId: g, numbers: ["08037221001"] }));
  });
  it("is read by its own owner only, never by another business or a non-owner", async () => {
    expect((await withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query("select 1 from messaging.consent_records"))).rowCount).toBe(1);
    expect((await withTenant({ tenantId: t, userId: member.userId, role: "marketing_lead" }, (q) => q.query("select 1 from messaging.consent_records"))).rowCount).toBe(0);
    expect((await withTenant({ tenantId: other, userId: otherOwner.userId, role: "owner" }, (q) => q.query("select 1 from messaging.consent_records"))).rowCount).toBe(0);
    expect(ok(await M.contactConsent(otherOwner, meta, { number: "08037221001" }))).toEqual([]);
  });
  it("can't be written or changed by a business", async () => {
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query(
      "insert into messaging.consent_records(tenant_id, msisdn, group_name) values ($1, 2348037229999, 'Forged')", [t]))).rejects.toThrow();
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query(
      "update messaging.consent_records set keep_until = now() where tenant_id = $1", [t]))).rejects.toThrow();
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query(
      "delete from messaging.consent_records where tenant_id = $1", [t]))).rejects.toThrow();
  });
  it("leaves the scheduled functions to scheduled work", async () => {
    const admin = await makeUser(null, "super_admin");
    await expect(withPlatform({ userId: admin }, (q) => q.query("select * from messaging.consent_storage_due(10)"))).rejects.toThrow(/scheduled work only/);
    await expect(withPlatform({ userId: admin }, (q) => q.query("select messaging.purge_consent_records()"))).rejects.toThrow(/scheduled work only/);
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query("select * from messaging.consent_storage_due(10)"))).rejects.toThrow();
  });
});

describe("kept proof: behaviour", () => {
  it("keeps a removed number's proof for four years, and Proof of consent still finds it for the owner", async () => {
    const rows = await kept(t);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ msisdn: "2348037221001", group_name: "Till sign-ups", consent_how: "in_store", charge_from: null });
    const years = (rows[0].keep_until.getTime() - rows[0].deleted_at.getTime()) / (365.25 * 86_400_000);
    expect(years).toBeGreaterThan(3.99);
    expect(years).toBeLessThan(4.01);
    const proof = ok(await M.contactConsent(owner, meta, { number: "08037221001" }));
    expect(proof).toHaveLength(1);
    expect(proof[0]).toMatchObject({ groupName: "Till sign-ups", how: "in_store", words: "Yes, text me offers." });
    expect(proof[0].deletedAt).toBeTruthy();
    // A marketing lead sees live numbers only: deleted numbers' proof is the owner's.
    expect(ok(await M.contactConsent(member, meta, { number: "08037221001" }))).toEqual([]);
  });
  it("keeps the group's name when a deleted group is purged with its numbers", async () => {
    ok(await M.deleteContactGroup(owner, meta, { groupId: g }));
    await asOwner("update messaging.contact_groups set deleted_at = now() - interval '31 days' where id = $1", [g]);
    expect(await M.purgeDeletedContactGroups()).toBeGreaterThanOrEqual(1);
    const rows = await kept(t);
    expect(rows.map((r) => r.msisdn).sort()).toEqual(["2348037221001", "2348037221002", "2348037221003"]);
    expect(rows.every((r) => r.group_name === "Till sign-ups")).toBe(true);
  });
  it("tells the owner once, six months after deletion, that storing the proof is charged from then", async () => {
    await asOwner("update messaging.consent_records set deleted_at = now() - interval '6 months 1 day' where tenant_id = $1", [t]);
    const first = await M.checkConsentRecords();
    expect(first.notified).toBeGreaterThanOrEqual(1);
    const notes = await asOwner<{ text: string; audience: string }>("select text, audience from messaging.notices where tenant_id = $1 and kind = 'consent_storage'", [t]);
    expect(notes).toHaveLength(1);
    expect(notes[0].audience).toBe("owner");
    expect(notes[0].text).toMatch(/3 deleted numbers for 6 months/);
    expect((await kept(t)).every((r) => r.charge_from !== null)).toBe(true);
    await M.checkConsentRecords();
    expect(await asOwner("select 1 from messaging.notices where tenant_id = $1 and kind = 'consent_storage'", [t])).toHaveLength(1);
    // Another business with nothing kept gets nothing.
    expect(await asOwner("select 1 from messaging.notices where tenant_id = $1 and kind = 'consent_storage'", [other])).toHaveLength(0);
  });
  it("removes proof once its four years are up", async () => {
    await asOwner("update messaging.consent_records set keep_until = now() - interval '1 day' where tenant_id = $1 and msisdn = 2348037221001", [t]);
    const r = await M.checkConsentRecords();
    expect(r.purged).toBeGreaterThanOrEqual(1);
    expect((await kept(t)).map((x) => x.msisdn).sort()).toEqual(["2348037221002", "2348037221003"]);
    const a = await asOwner("select 1 from platform.audit_log where action = 'sms.consent_records_checked'");
    expect(a.length).toBeGreaterThanOrEqual(1);
  });
  it("keeps an older number's proof from its group's note", async () => {
    const before = (await kept(t)).length;
    const g2 = ok(await M.createContactGroup(owner, meta, { name: "Second list", consentSource: "Website form" })).id;
    // Old-style number: no record of its own, but its group has a consent source, so its proof is kept too.
    await asOwner("insert into messaging.contacts(group_id, tenant_id, msisdn, network) values ($1, $2, 2348037221009, 'mtn')", [g2, t]);
    ok(await M.removeGroupNumbers(owner, meta, { groupId: g2, numbers: ["08037221009"] }));
    const rows = await kept(t);
    expect(rows.length).toBe(before + 1);
    expect(rows.at(-1)).toMatchObject({ msisdn: "2348037221009", group_name: "Second list", consent_how: null });
  });
});
