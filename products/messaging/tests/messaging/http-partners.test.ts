import { describe, it, expect, beforeAll } from "vitest";
import { Client } from "pg";
import { randomBytes } from "node:crypto";
import * as M from "@/products/messaging/messaging";
import { HttpProfile, partnerReportToken, partnerReportUrl } from "@/products/messaging/messaging/http-partners";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { decryptSecret } from "@/shared/security/crypto";
import { withPlatform } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/**
 * Partners we buy SMS from that only offer an HTTP API (migration 0107, owner 21 Dec 2026): the super admin saves a
 * profile that says how the partner's API is laid out; the database keeps TLS (or a private line) compulsory and the
 * key sealed for the gateway; the gateway reads the profile from gw_config; each partner gets a secret report address
 * whose token is made the same way here and in the gateway (PartnerReportTokens).
 */

const meta = { ip: "203.0.113.9", userAgent: "vitest http partners" };
const ok = <T>(r: M.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const no = <T>(r: M.Result<T>) => { if (r.ok) throw new Error("expected a refusal"); return r; };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
async function asGateway<T = Record<string, unknown>>(sql: string, args: unknown[] = []): Promise<T[]> {
  const c = new Client({ connectionString: process.env.SMSGW_TEST_DATABASE_URL });
  await c.connect();
  try { return (await c.query(sql, args)).rows as T[]; } finally { await c.end(); }
}

const PROFILE = { path: "/v1/{system_id}/sms", body: "json", auth: "bearer", to: "destination", from: "sender", text: "sms.text", number: "plus",
  report_url: "callback", ref: "client_ref", extra: { channel: "generic" }, id: "messages.0.messageId",
  report: { list: "results", id: "messageId", status: "status", error: "error.code", states: { delivered: "DELIVRD", failed: "UNDELIV" } } };
const httpPartner = (over: Record<string, unknown> = {}) => ({ name: "Web route " + randomBytes(3).toString("hex"), kind: "http", host: "api.partner.example.test",
  port: 443, tls: true, systemId: "acct-0042", binds: 1, tps: 20, windowSize: 10, currency: "NGN", status: "active", httpProfile: PROFILE, ...over });

let admin: Actor, owner: Actor;
const key = Buffer.alloc(32, 7);

beforeAll(async () => {
  process.env.SMS_PARTNER_KEY = key.toString("base64");
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  const t = await makeTenant();
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner", products: { prove: true, launch: true, run: false, sms: true } };
});

describe("HTTP partners (super admin)", () => {
  it("only the super admin adds one; it is saved with its profile and the gateway reads it", async () => {
    await expect(M.savePartner(owner, meta, httpPartner())).rejects.toThrow(ForbiddenError);
    const { id } = ok(await M.savePartner(admin, meta, httpPartner()));
    const [row] = await db<{ kind: string; port: number; http_profile: Record<string, unknown>; status: string }>(
      "select kind, port, http_profile, status from messaging.partners where id = $1", [id]);
    expect(row).toMatchObject({ kind: "http", port: 443, status: "paused" });
    expect(row.http_profile).toMatchObject({ path: "/v1/{system_id}/sms", id: "messages.0.messageId" });
    // Needs its key before it can go live, as SMPP partners need their password.
    ok(await M.setPartnerPassword(admin, meta, { partnerId: id, password: "sk_test_" + "x".repeat(120) }));
    ok(await M.savePartner(admin, meta, { ...httpPartner(), partnerId: id }));
    const [cfg] = await asGateway<{ c: { partners: { id: string; kind: string; http: Record<string, unknown> | null }[] } }>("select messaging.gw_config() c");
    const seen = cfg.c.partners.find((p) => p.id === id);
    expect(seen?.kind).toBe("http");
    expect(seen?.http).toMatchObject({ body: "json", auth: "bearer" });
    const [s] = await asGateway<{ s: string }>("select messaging.gw_partner_secret($1) s", [id]);
    expect(decryptSecret(s.s, key, `sms-partner:${id}`)).toBe("sk_test_" + "x".repeat(120));
    const [a] = await db<{ metadata: { kind: string; httpProfile: { path: string } } }>(
      "select metadata from platform.audit_log where action = 'sms.partner_added' and target_id = $1", [id]);
    expect(a.metadata.kind).toBe("http");
    expect(a.metadata.httpProfile.path).toBe("/v1/{system_id}/sms");
  });

  it("refuses plain HTTP, ports that belong to other services, and a key with line breaks", async () => {
    no(await M.savePartner(admin, meta, httpPartner({ tls: false })));
    no(await M.savePartner(admin, meta, httpPartner({ port: 80 })));
    no(await M.savePartner(admin, meta, httpPartner({ httpProfile: undefined })));
    // The database holds the line too, whatever the app sends.
    await expect(asOwner("insert into messaging.partners(name, kind, host, port, tls, system_id, binds, tps, window_size, currency, http_profile) values ('raw', 'http', 'h.example.test', 443, false, 'a', 1, 1, 1, 'NGN', '{}')"))
      .rejects.toThrow(/partners_http_secure/);
    await expect(asOwner("insert into messaging.partners(name, kind, host, port, tls, system_id, binds, tps, window_size, currency) values ('raw2', 'smpp', 'h.example.test', 443, true, 'a', 1, 1, 1, 'NGN')"))
      .rejects.toThrow(/partners_port_check/);
    await expect(asOwner("insert into messaging.partners(name, kind, host, port, tls, system_id, binds, tps, window_size, currency) values ('raw3', 'http', 'h.example.test', 443, true, 'a', 1, 1, 1, 'NGN')"))
      .rejects.toThrow(/partners_http_profile/);
    const { id } = ok(await M.savePartner(admin, meta, httpPartner()));
    no(await M.setPartnerPassword(admin, meta, { partnerId: id, password: "sk_live\r\nX-Evil: 1" }));
    no(await M.setPartnerPassword(admin, meta, { partnerId: id, password: "sk_live_\u00e9" }));
  });

  it("moving the key to a new path, header or body clears it, as a new address does (S-348)", async () => {
    const { id } = ok(await M.savePartner(admin, meta, httpPartner()));
    ok(await M.setPartnerPassword(admin, meta, { partnerId: id, password: "sk_test_abc" }));
    ok(await M.savePartner(admin, meta, { ...httpPartner(), partnerId: id, tps: 30 }));
    expect((await db<{ has_credentials: boolean }>("select has_credentials from messaging.partners where id = $1", [id]))[0].has_credentials).toBe(true);
    ok(await M.savePartner(admin, meta, { ...httpPartner(), partnerId: id, httpProfile: { ...PROFILE, auth: "header", auth_name: "X-API-Key" } }));
    expect((await db<{ status: string; has_credentials: boolean }>("select status, has_credentials from messaging.partners where id = $1", [id]))[0])
      .toEqual({ status: "paused", has_credentials: false });
    // The database refuses a change of kind whoever writes it.
    await expect(asOwner("update messaging.partners set kind = 'smpp', http_profile = null, port = 2775 where id = $1", [id])).rejects.toThrow(/between SMPP and HTTP/);
  });

  it("refuses profiles that would put the key where it leaks, break the request, or never show a delivery", () => {
    for (const bad of [
      { ...PROFILE, auth: "header", auth_name: "Host" },
      { ...PROFILE, auth: "header" },
      { ...PROFILE, path: "/a/../b" },
      { ...PROFILE, path: "/send?key=abc" },
      { ...PROFILE, to: "a b" },
      { ...PROFILE, report: { ...PROFILE.report, states: { failed: "UNDELIV" } } },
      { ...PROFILE, body: "xml" },
      { ...PROFILE, surprise: true },
      // Fixed fields are readable and audited, so no secret goes there (S-349).
      { ...PROFILE, extra: { api_key: "abc" } },
      { ...PROFILE, extra: { Password: "abc" } },
    ]) expect(HttpProfile.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    expect(HttpProfile.safeParse(PROFILE).success).toBe(true);
  });

  it("an SMPP partner can't carry HTTP settings, and no partner changes between SMPP and HTTP", async () => {
    no(await M.savePartner(admin, meta, httpPartner({ kind: "smpp", port: 2775, systemId: "plgw" })));
    const { id } = ok(await M.savePartner(admin, meta, httpPartner()));
    no(await M.savePartner(admin, meta, { ...httpPartner({ kind: "smpp", port: 2775, systemId: "plgw", httpProfile: undefined }), partnerId: id }));
    const [row] = await db<{ kind: string }>("select kind from messaging.partners where id = $1", [id]);
    expect(row.kind).toBe("http");
  });

  it("each partner's report address has a secret the gateway makes the same way", () => {
    const id = "11111111-1111-1111-1111-111111111111";
    // The same value HttpPartnerLinkTest expects from PartnerReportTokens.
    expect(partnerReportToken(id, key)).toBe("TUI3tE5uYALwlo5AfZ078VNzJdsvNNjZOlAMhdKm0TA");
    expect(partnerReportToken("22222222-2222-2222-2222-222222222222", key)).not.toBe(partnerReportToken(id, key));
    const before = process.env.SMS_GATEWAY_PUBLIC_URL;
    try {
      delete process.env.SMS_GATEWAY_PUBLIC_URL;
      expect(partnerReportUrl(id, key)).toBeNull();
      process.env.SMS_GATEWAY_PUBLIC_URL = "https://sms.example.test/";
      expect(partnerReportUrl(id, key)).toBe(`https://sms.example.test/v1/partner-reports/${id}/TUI3tE5uYALwlo5AfZ078VNzJdsvNNjZOlAMhdKm0TA`);
    } finally { if (before === undefined) delete process.env.SMS_GATEWAY_PUBLIC_URL; else process.env.SMS_GATEWAY_PUBLIC_URL = before; }
  });

  it("the new refusal code reads in plain words", async () => {
    const [r] = await db<{ m: string }>("select messaging.gw_error_meaning('1043', 'failed') m");
    expect(r.m).toMatch(/network refused/);
  });
});
