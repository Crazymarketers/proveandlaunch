import { describe, it, expect, beforeAll } from "vitest";
import * as M from "@/products/messaging/messaging";
import type { Actor } from "@/platform/identity/permissions";
import { ForbiddenError } from "@/platform/identity/errors";
import { withTenant } from "@/shared/db/tenant";
import { asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/*
 * Migration 0116 (IND-024 G11 and G12). Isolation and permission first: a business reads only its own per-network
 * statuses and can't write them, another business sees nothing, and consent lookups never cross businesses. Then the
 * behaviour: the super admin records each network's answer (a refusal needs a note, a partner's name is refused),
 * removes one, saves the letter's date and registry; every uploaded number keeps when, how and to what it agreed, a
 * split copies that, and old numbers show the group's note.
 */

const meta = { ip: "203.0.113.115", userAgent: "vitest sender networks" };
const SMS = { prove: true, launch: true, run: false, sms: true };
const ok = <T>(r: M.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
let t: string, other: string, sender: string, otherSender: string;
let owner: Actor, otherOwner: Actor, admin: Actor;

beforeAll(async () => {
  t = await makeTenant(); other = await makeTenant();
  await asOwner("update identity.tenants set products = $2 where id = any($1)", [[t, other], JSON.stringify(SMS)]);
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner", products: SMS };
  otherOwner = { userId: await makeUser(other, "owner"), tenantId: other, role: "owner", products: SMS };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  // Mozambique keeps these routes apart from other test files' Nigerian ones. Networks must be ones we route to (S-375).
  const partner = (await asOwner<{ id: string }>("insert into messaging.partners(name, kind, host, port, currency) values ('Carrierco Mz', 'smpp', 'smsc.example.test', 2775, 'NGN') returning id::text"))[0].id;
  for (const net of ["mz_vodacom", "mz_movitel", "mz_tmcel"])
    await asOwner("insert into messaging.routes(country, network, class, partner_ids) values ('MZ', $1, 'marketing', $2) on conflict do nothing", [net, [partner]]);
  sender = (await asOwner<{ id: string }>("insert into messaging.sender_ids(tenant_id, sender, country, status) values ($1, 'NetsMZ', 'MZ', 'approved') returning id::text", [t]))[0].id;
  otherSender = (await asOwner<{ id: string }>("insert into messaging.sender_ids(tenant_id, sender, country, status) values ($1, 'OtherMZ', 'MZ', 'approved') returning id::text", [other]))[0].id;
});

describe("sender status per network: isolation and permissions first", () => {
  beforeAll(async () => {
    ok(await M.setSenderNetwork(admin, meta, { senderId: sender, network: "mz_vodacom", status: "approved" }));
    ok(await M.setSenderNetwork(admin, meta, { senderId: otherSender, network: "mz_movitel", status: "submitted" }));
  });
  it("shows a business only its own names' networks", async () => {
    const mine = await M.mySenderNetworks(owner, [sender, otherSender]);
    expect(mine[sender]?.map((n) => n.network)).toEqual(["mz_vodacom"]);
    expect(mine[otherSender]).toBeUndefined();
  });
  it("never lets a business write a network's answer", async () => {
    await expect(M.setSenderNetwork(owner, meta, { senderId: sender, network: "mz_tmcel", status: "approved" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) =>
      q.query("insert into messaging.sender_networks(sender_id, tenant_id, network, status) values ($1, $2, 'mz_tmcel', 'approved')", [sender, t]))).rejects.toThrow(/row-level security/);
  });
  it("refuses a row whose business doesn't match its sender name", async () => {
    await expect(asOwner("insert into messaging.sender_networks(sender_id, tenant_id, network, status) values ($1, $2, 'mz_tmcel', 'approved')", [sender, other]))
      .rejects.toThrow(/foreign key/);
  });
  it("never lets a business's own request claim a registry listing or a letter date (S-374)", async () => {
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) =>
      q.query("insert into messaging.sender_ids(tenant_id, sender, country, requested_by, registry, registry_ref) values ($1, 'SneakMZ', 'MZ', $2, 'mef', 'X1')", [t, owner.userId])))
      .rejects.toThrow(/row-level security/);
  });
});

describe("sender status per network: the super admin's answers", () => {
  it("needs a note to refuse, keeps partner names out, takes only networks we route to, updates and removes", async () => {
    expect((await M.setSenderNetwork(admin, meta, { senderId: sender, network: "mz_tmcel", status: "refused" })).ok).toBe(false);
    expect((await M.setSenderNetwork(admin, meta, { senderId: sender, network: "carrierco", status: "approved" })).ok).toBe(false);
    expect((await M.setSenderNetwork(admin, meta, { senderId: sender, network: "mz_tmcel", status: "submitted", note: "Waiting on Carrierco Mz" })).ok).toBe(false);
    ok(await M.setSenderNetwork(admin, meta, { senderId: sender, network: "MZ_Tmcel", status: "refused", note: "The network wants the brand's letter." }));
    ok(await M.setSenderNetwork(admin, meta, { senderId: sender, network: "mz_tmcel", status: "approved" }));
    let nets = (await M.mySenderNetworks(owner, [sender]))[sender];
    expect(nets.find((n) => n.network === "mz_tmcel")).toMatchObject({ status: "approved", note: null });
    ok(await M.setSenderNetwork(admin, meta, { senderId: sender, network: "mz_tmcel", status: null }));
    nets = (await M.mySenderNetworks(owner, [sender]))[sender];
    expect(nets.map((n) => n.network)).toEqual(["mz_vodacom"]);
    expect((await M.setSenderNetwork(admin, meta, { senderId: sender, network: "mz_tmcel", status: null })).ok).toBe(false);
  });
  it("saves the letter's date and registry, flags an old letter, and refuses a future one", async () => {
    const old = new Date(Date.now() - 45 * 86_400_000).toISOString().slice(0, 10);
    expect(ok(await M.setSenderRegistry(admin, meta, { senderId: sender, loaSignedOn: old, registry: "mef", registryRef: "MEF-1234" })).loaStale).toBe(true);
    const reg = (await M.senderRegistryDetails(admin, [sender]))[sender];
    expect(reg).toMatchObject({ loaSignedOn: old, registry: "mef", registryRef: "MEF-1234" });
    expect(reg.networks.find((n) => n.network === "mz_vodacom")).toBeTruthy();
    const who = await asOwner<{ u: string | null }>("select updated_by::text u from messaging.sender_networks where sender_id = $1 and network = 'mz_vodacom'", [sender]);
    expect(who[0].u).toBe(admin.userId);
    expect((await M.setSenderRegistry(admin, meta, { senderId: sender, loaSignedOn: "2026-02-31", registry: null, registryRef: null })).ok).toBe(false);
    expect((await M.setSenderRegistry(admin, meta, { senderId: sender, loaSignedOn: "2001-01-01", registry: null, registryRef: null })).ok).toBe(false);
    expect((await M.setSenderRegistry(admin, meta, { senderId: sender, loaSignedOn: "2999-01-01", registry: null, registryRef: null })).ok).toBe(false);
    expect((await M.setSenderRegistry(admin, meta, { senderId: sender, loaSignedOn: null, registry: null, registryRef: "X1" })).ok).toBe(false);
    const audits = await asOwner<{ n: number }>("select count(*)::int n from platform.audit_log where target_id = $1 and action in ('sms.sender_network_set','sms.sender_registry_set')", [sender]);
    expect(audits[0].n).toBeGreaterThanOrEqual(5);
  });
});

describe("consent kept per number", () => {
  let g: string;
  beforeAll(async () => {
    g = ok(await M.createContactGroup(owner, meta, { name: "Shop sign-ups", consentSource: "Signed up at the till" })).id;
  });
  it("needs to know how people agreed, and a sensible date", async () => {
    expect((await M.addGroupNumbers(owner, meta, { groupId: g, numbers: ["08031110001"], consent: true })).ok).toBe(false);
    expect((await M.addGroupNumbers(owner, meta, { groupId: g, numbers: ["08031110001"], consent: true, consentHow: "in_store", consentOn: "2999-01-01" })).ok).toBe(false);
    expect((await M.addGroupNumbers(owner, meta, { groupId: g, numbers: ["08031110001"], consent: true, consentHow: "in_store", consentOn: "1990-01-01" })).ok).toBe(false);
  });
  it("keeps when, how and the wording on every number, and a split copies it", async () => {
    ok(await M.addGroupNumbers(owner, meta, { groupId: g, numbers: ["08031110001", "08021110002"], consent: true, consentHow: "in_store",
      consentWords: "Yes, text me offers.", consentOn: "2026-11-30" }));
    const proof = ok(await M.contactConsent(owner, meta, { number: "0803 111 0001" }));
    expect(proof).toHaveLength(1);
    expect(proof[0]).toMatchObject({ groupName: "Shop sign-ups", how: "in_store", words: "Yes, text me offers." });
    expect(new Date(proof[0].at!).toISOString().slice(0, 10)).toBe("2026-11-30");
    ok(await M.splitContactGroup(owner, meta, { groupId: g }));
    const after = ok(await M.contactConsent(owner, meta, { number: "08031110001" }));
    expect(after).toHaveLength(2);
    expect(after.every((p) => p.how === "in_store" && p.words === "Yes, text me offers.")).toBe(true);
  });
  it("shows the group's note for numbers saved before per-number records", async () => {
    await asOwner("insert into messaging.contacts(group_id, tenant_id, msisdn, network) values ($1, $2, 2348051110003, 'glo')", [g, t]);
    const proof = ok(await M.contactConsent(owner, meta, { number: "08051110003" }));
    expect(proof[0]).toMatchObject({ at: null, how: null, groupSource: "Signed up at the till" });
  });
  it("follows the department rule: a salesperson can't see marketing's numbers, the owner can (S-376)", async () => {
    const member: Actor = { userId: await makeUser(t, "marketing_member"), tenantId: t, role: "marketing_member", products: SMS };
    const sales: Actor = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales", products: SMS };
    const mg = ok(await M.createContactGroup(member, meta, { name: "Marketing only", consentSource: "Signed up online" })).id;
    ok(await M.addGroupNumbers(member, meta, { groupId: mg, numbers: ["08091110009"], consent: true, consentHow: "web_form" }));
    expect(ok(await M.contactConsent(sales, meta, { number: "08091110009" }))).toEqual([]);
    expect(ok(await M.contactConsent(owner, meta, { number: "08091110009" }))).toHaveLength(1);
  });
  it("refuses an impossible consent date instead of moving it", async () => {
    expect((await M.addGroupNumbers(owner, meta, { groupId: g, numbers: ["08031110005"], consent: true, consentHow: "call", consentOn: "2026-02-31" })).ok).toBe(false);
  });
  it("never finds another business's numbers, and refuses a broken record", async () => {
    expect(ok(await M.contactConsent(otherOwner, meta, { number: "08031110001" }))).toEqual([]);
    expect((await M.contactConsent(owner, meta, { number: "12" })).ok).toBe(false);
    await expect(asOwner("insert into messaging.contacts(group_id, tenant_id, msisdn, network, consent_how) values ($1, $2, 2348051110004, 'glo', 'web_form')", [g, t]))
      .rejects.toThrow(/contacts_consent_valid/);
    const a = await asOwner<{ m: Record<string, unknown> }>("select metadata m from platform.audit_log where action = 'sms.consent_looked_up' and tenant_id = $1 order by id desc limit 1", [t]);
    expect(JSON.stringify(a[0].m)).not.toContain("803111");
  });
});
