import { describe, it, expect, beforeAll } from "vitest";
import * as M from "@/products/messaging/messaging";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withTenant } from "@/shared/db/tenant";
import { asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/*
 * The super admin's queue and connection controls (owner, 20 Dec 2026: "routing option, queuing option, every option
 * that a super admin should have, both for SMPP and HTTP"). Permission first: no business role reaches any of them,
 * and the definer functions return nothing outside the platform. Then each control does one thing and is audited.
 */

const meta = { ip: "203.0.113.91", userAgent: "vitest platform controls" };
const SMS = { prove: true, launch: true, run: false, sms: true };
let t: string, owner: Actor, admin: Actor, campaign: string, key: string;

beforeAll(async () => {
  t = await makeTenant();
  await asOwner("update identity.tenants set products = $2 where id = $1", [t, JSON.stringify(SMS)]);
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner", products: SMS };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  campaign = (await asOwner<{ id: string }>(`insert into messaging.campaigns(tenant_id, name, sender, class, text_enc, parts, encoding, status, started_at, recipients)
    values ($1, 'Queue test', 'ShopPC', 'marketing', 'v1.x', 1, 'gsm7', 'draft', now(), 10) returning id::text`, [t]))[0].id;
  // Started as the gateway's start would (an insert outside the platform always lands as a draft).
  await asOwner("update messaging.campaigns set status = 'running', started_at = now() where id = $1", [campaign]);
  key = (await asOwner<{ id: string }>(`insert into messaging.api_keys(tenant_id, prefix, secret_hash, label) values ($1, $2, $3, 'Shop app') returning id::text`,
    [t, "pc" + Math.random().toString(36).slice(2, 10).padEnd(8, "0"), "a".repeat(64)]))[0].id;
  await asOwner("insert into messaging.webhook_settings(tenant_id, url) values ($1, 'https://hooks.example.com/sms/secret-token')", [t]);
});

describe("SMS platform controls: who may use them", () => {
  it("refuses every business role", async () => {
    await expect(M.platformCampaigns(owner)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(M.setCampaignCap(owner, meta, { campaignId: campaign, cap: 10, reason: "x" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(M.listAllApiKeys(owner)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(M.changeApiKey(owner, meta, { action: "revoke", keyId: key, reason: "x" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(M.listAllWebhooks(owner)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(M.listCampaignLimits(owner, [t])).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("returns nothing from the definer functions inside a business", async () => {
    const rows = await withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, async (q) => (await q.query("select * from messaging.platform_campaigns(null)")).rows);
    expect(rows).toEqual([]);
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query("select messaging.platform_set_campaign_cap($1, 5)", [campaign])))
      .rejects.toThrow(/platform only/);
  });
});

describe("SMS platform controls: queues", () => {
  it("lists sending campaigns without their text", async () => {
    const list = await M.platformCampaigns(admin, t);
    expect(list.map((c) => c.name)).toEqual(["Queue test"]);
    expect(JSON.stringify(list)).not.toContain("v1.x");
  });

  it("sets and lifts a campaign's speed ceiling, audited with the reason", async () => {
    expect((await M.setCampaignCap(admin, meta, { campaignId: campaign, cap: 120, reason: "Network struggling" })).ok).toBe(true);
    expect((await M.platformCampaigns(admin, t))[0].capPerMinute).toBe(120);
    expect((await M.setCampaignCap(admin, meta, { campaignId: campaign, cap: null, reason: "Network fine again" })).ok).toBe(true);
    expect((await M.platformCampaigns(admin, t))[0].capPerMinute).toBeNull();
    const a = await asOwner<{ reason: string }>("select reason from platform.audit_log where target_id = $1 and action = 'sms.campaign_cap_set' order by at", [campaign]);
    expect(a.map((x) => x.reason)).toEqual(["Network struggling", "Network fine again"]);
    expect((await M.setCampaignCap(admin, meta, { campaignId: campaign, cap: 0, reason: "x" })).ok).toBe(false);
  });

  it("shows the default limits until the super admin sets a business's own", async () => {
    expect((await M.listCampaignLimits(admin, [t]))[0]).toMatchObject({ ...M.DEFAULT_LIMITS, custom: false });
    expect((await M.setCampaignLimits(admin, meta, { tenantId: t, perMinute: 900, maxRunning: 2, maxDrafts: 5, maxWaiting: 10000 })).ok).toBe(true);
    expect((await M.listCampaignLimits(admin, [t]))[0]).toMatchObject({ perMinute: 900, maxRunning: 2, custom: true });
  });
});

describe("SMS platform controls: HTTP keys and webhooks", () => {
  it("lists keys without their secret and webhooks by host only", async () => {
    const keys = await M.listAllApiKeys(admin, t);
    expect(keys).toHaveLength(1);
    expect(JSON.stringify(keys)).not.toContain("a".repeat(64));
    const hooks = (await M.listAllWebhooks(admin)).filter((h) => h.tenantId === t);
    expect(hooks).toEqual([expect.objectContaining({ host: "hooks.example.com" })]);
    expect(JSON.stringify(hooks)).not.toContain("secret-token");
  });

  it("sets a key's speed and message types, then revokes it for good", async () => {
    expect((await M.changeApiKey(admin, meta, { action: "limits", keyId: key, tps: 50, classes: ["transactional"], reason: "Bank alerts" })).ok).toBe(true);
    expect((await M.listAllApiKeys(admin, t))[0]).toMatchObject({ tps: 50, classes: ["transactional"] });
    expect((await M.changeApiKey(admin, meta, { action: "revoke", keyId: key, reason: "Leaked" })).ok).toBe(true);
    expect((await M.listAllApiKeys(admin, t))[0].status).toBe("revoked");
    const again = await M.changeApiKey(admin, meta, { action: "limits", keyId: key, tps: 5, classes: ["marketing"], reason: "x" });
    expect(again.ok).toBe(false);
    const a = await asOwner<{ action: string }>("select action from platform.audit_log where target_id = $1 order by at", [key]);
    expect(a.map((x) => x.action)).toEqual(["sms.api_key_limits_set", "sms.api_key_revoked_platform"]);
  });
});
