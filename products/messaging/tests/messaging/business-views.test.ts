import { describe, it, expect, beforeAll } from "vitest";
import * as M from "@/products/messaging/messaging";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/*
 * What the Marketing department's SMS screens read (owner, 13 Dec 2026: build the screens). Each business sees only
 * its own figures and sender names; salespeople, and businesses without the SMS add-on, see nothing.
 * Uganda (UG) is used so no other test's sender names get in the way.
 */

const meta = { ip: "203.0.113.31", userAgent: "vitest business views" };
const SMS = { prove: true, launch: true, run: false, sms: true };
let a: string, b: string, owner: Actor, member: Actor, other: Actor, sales: Actor;

beforeAll(async () => {
  a = await makeTenant(); b = await makeTenant();
  for (const t of [a, b]) await asOwner("update identity.tenants set products = $2 where id = $1", [t, JSON.stringify(SMS)]);
  owner = { userId: await makeUser(a, "owner"), tenantId: a, role: "owner", products: SMS };
  member = { userId: await makeUser(a, "marketing_member"), tenantId: a, role: "marketing_member", products: SMS };
  // Every business role sends SMS since 20 Dec 2026; this person stands for someone whose business has SMS switched off.
  sales = { userId: await makeUser(a, "sales"), tenantId: a, role: "sales", products: { ...SMS, sms: false } };
  other = { userId: await makeUser(b, "owner"), tenantId: b, role: "owner", products: SMS };
  await asOwner(`insert into messaging.sender_ids(tenant_id, sender, country, status, note) values ($1, 'ShopUG', 'UG', 'approved', null),
    ($1, 'NopeUG', 'UG', 'refused', 'Name belongs to another company'), ($2, 'OtherUG', 'UG', 'requested', null)`, [a, b]);
  await asOwner(`insert into messaging.campaigns(tenant_id, name, sender, class, text_enc, parts, encoding) values ($1, 'Draft', 'ShopUG', 'marketing', 'v1.x', 1, 'gsm7')`, [a]);
});

describe("Marketing SMS views", () => {
  it("show a business only its own sender names, approved first, with the super admin's note", async () => {
    const mine = await M.mySenderIds(member);
    expect(mine.map((s) => [s.sender, s.status])).toEqual([["ShopUG", "approved"], ["NopeUG", "refused"]]);
    expect(mine[1].note).toBe("Name belongs to another company");
    expect((await M.mySenderIds(other)).map((s) => s.sender)).toEqual(["OtherUG"]);
  });

  it("give the business's own overview", async () => {
    const o = await M.smsOverview(owner);
    expect(o.campaigns.drafts).toBe(1);
    expect(o.last24h.accepted).toBe(0);
    expect(o.transactional).toBe(false);
    expect((await M.smsOverview(other)).campaigns.drafts).toBe(0);
  });

  it("open one campaign by id only for its own business (a bad or foreign id is simply not found)", async () => {
    const [c] = await M.listCampaigns(owner);
    expect((await M.getCampaign(owner, c.id))?.name).toBe("Draft");
    // A member sees only campaigns they made or started (migration 0091); this one was made by nobody in particular.
    expect(await M.getCampaign(member, c.id)).toBeNull();
    expect(await M.getCampaign(other, c.id)).toBeNull();
    expect(await M.getCampaign(owner, "not-a-uuid")).toBeNull();
    await expect(M.getCampaign(sales, c.id)).rejects.toThrow(ForbiddenError);
  });

  it("keep keys, the webhook and sender requests to SMS managers (S-182)", async () => {
    const id = "00000000-0000-4000-8000-000000000000";
    for (const call of [() => M.setSmsPassword(member, meta, { userId: id }), () => M.smsSignins(member), () => M.revokeApiKey(member, meta, { keyId: id }),
      () => M.setWebhook(member, meta, { url: null }), () => M.rotateWebhookSecret(member, meta), () => M.requestSenderId(member, meta, { sender: "MemberUG", country: "UG" }),
      () => M.listApiKeys(member), () => M.getWebhook(member), () => M.listSmppLogins(member)])
      await expect(call()).rejects.toThrow(ForbiddenError);
    expect(await M.listApiKeys(owner)).toEqual([]);
  });

  it("show a marketing member only replies to campaigns they can see, managers every reply (S-181)", async () => {
    const dd = () => [...crypto.getRandomValues(new Uint8Array(32))].map((x) => x.toString(16).padStart(2, "0")).join("");
    await asOwner(`insert into messaging.inbound_messages(tenant_id, to_number, msisdn, keyword, matched_by, dedupe) values
      ($1, '33021', 256700000001, null, 'number', $2), ($1, '33021', 256700000002, 'stop', 'number', $3)`, [a, dd(), dd()]);
    expect((await M.listReplies(owner)).map((r) => r.from).sort()).toEqual(["256700000001", "256700000002"]);
    // A STOP that answers no message has no department, so only SMS managers see it (security review, 20 Dec 2026):
    // with every department sending, it may answer anyone's text. Keyword replies to their own campaigns still show.
    expect((await M.listReplies(member)).map((r) => r.from)).toEqual([]);
    expect(await M.listReplies(other)).toEqual([]);
  });

  it("refuse a sender note that names a partner, because the business reads it (S-183)", async () => {
    const admin: Actor = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
    await asOwner(`insert into messaging.partners(name, kind, host, port, currency, status, system_id, binds, tps, tls)
      values ('Zetaroute Wholesale', 'smpp', 'smsc-z.example.test', 2775, 'UGX', 'paused', 'zz', 1, 10, true)`);
    const [req] = await asOwner<{ id: string }>("insert into messaging.sender_ids(tenant_id, sender, country) values ($1, 'AskUG', 'UG') returning id::text", [b]);
    const r = await M.decideSenderId(admin, meta, { senderId: req.id, approve: false, note: "Refused by zetaroute wholesale" });
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.field).toBe("note");
    expect((await M.decideSenderId(admin, meta, { senderId: req.id, approve: false, note: "Use your brand name" })).ok).toBe(true);
  });

  it("are refused to salespeople and to a business without the SMS add-on", async () => {
    await expect(M.smsOverview(sales)).rejects.toThrow(ForbiddenError);
    await expect(M.mySenderIds(sales)).rejects.toThrow(ForbiddenError);
    const off = { ...owner, products: { ...SMS, sms: false } };
    await expect(M.smsOverview(off)).rejects.toThrow(ForbiddenError);
  });
});
