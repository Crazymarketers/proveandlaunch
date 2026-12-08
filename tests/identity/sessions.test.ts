import { describe, it, expect, beforeAll } from "vitest";
import { createSession, getSession, revokeSession, revokeAllSessions, SESSION } from "@/modules/identity/sessions";
import { hashToken } from "@/shared/security/crypto";
import { makeTenant, makeUser, PLATFORM_ACTOR } from "../helpers/fixtures";
import { withPlatform } from "@/shared/db/tenant";

let tenant: string, sales: string;
beforeAll(async () => {
  tenant = await makeTenant();
  sales = await makeUser(tenant, "sales_rep");
});

const meta = { ip: "203.0.113.5", userAgent: "vitest" };

describe("sessions", () => {
  it("stores only the token hash", async () => {
    const { token } = await createSession(sales, { ...meta, mfaPassed: false });
    const rows = await withPlatform(PLATFORM_ACTOR, (q) =>
      q.query("select token_hash from identity.sessions where user_id = $1", [sales]));
    const hashes = rows.rows.map((r) => r.token_hash);
    expect(hashes).toContain(hashToken(token));
    expect(hashes).not.toContain(token);
  });

  it("returns the user for a fresh session", async () => {
    const { token } = await createSession(sales, { ...meta, mfaPassed: false });
    const s = await getSession(token);
    expect(s).toMatchObject({ userId: sales, tenantId: tenant, role: "sales_rep" });
  });

  it("returns null for an unknown token", async () => {
    expect(await getSession("nope")).toBeNull();
  });

  it("returns null after the absolute expiry", async () => {
    const { token } = await createSession(sales, { ...meta, mfaPassed: false });
    await withPlatform(PLATFORM_ACTOR, (q) =>
      q.query("update identity.sessions set expires_at = now() - interval '1 second' where token_hash = $1", [hashToken(token)]));
    expect(await getSession(token)).toBeNull();
  });

  it(`returns null when idle for over ${SESSION.idleMinutes} minutes`, async () => {
    const { token } = await createSession(sales, { ...meta, mfaPassed: false });
    await withPlatform(PLATFORM_ACTOR, (q) =>
      q.query("update identity.sessions set last_seen_at = now() - interval '31 minutes' where token_hash = $1", [hashToken(token)]));
    expect(await getSession(token)).toBeNull();
  });

  it("returns null after revoke", async () => {
    const { token } = await createSession(sales, { ...meta, mfaPassed: false });
    await revokeSession(token);
    expect(await getSession(token)).toBeNull();
  });

  it("revokeAllSessions ends every session for the user", async () => {
    const a = await createSession(sales, { ...meta, mfaPassed: false });
    const b = await createSession(sales, { ...meta, mfaPassed: false });
    await revokeAllSessions(sales);
    expect(await getSession(a.token)).toBeNull();
    expect(await getSession(b.token)).toBeNull();
  });

  it("a session whose business is suspended returns null", async () => {
    const t = await makeTenant();
    const u = await makeUser(t, "sales_rep");
    const { token } = await createSession(u, { ...meta, mfaPassed: false });
    expect(await getSession(token)).not.toBeNull();
    await withPlatform(PLATFORM_ACTOR, (q) => q.query("update identity.tenants set status = 'suspended' where id = $1", [t]));
    expect(await getSession(token)).toBeNull();
  });

  it("a role that needs MFA gets no session until MFA has passed", async () => {
    const owner = await makeUser(tenant, "owner");
    const pending = await createSession(owner, { ...meta, mfaPassed: false });
    expect(await getSession(pending.token)).toBeNull();
    const full = await createSession(owner, { ...meta, mfaPassed: true });
    expect(await getSession(full.token)).toMatchObject({ role: "owner" });
  });
});
