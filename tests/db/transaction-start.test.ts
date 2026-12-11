import { describe, it, expect } from "vitest";
import { isSafeContext, signContext, withTenant, withAnonymous } from "@/shared/db/tenant";
import { makeTenant, makeUser } from "../helpers/fixtures";

/**
 * Each transaction starts with "begin" and the signed context in one round trip (speed sweep 2026-12-07). The context is
 * written into the SQL text, so only base64, a dot and hex may pass.
 */
describe("starting a transaction", () => {
  it("only lets a real signed context into the SQL text", () => {
    expect(isSafeContext(signContext({ t: "00000000-0000-0000-0000-000000000001", u: "00000000-0000-0000-0000-000000000002", r: "owner" }))).toBe(true);
    expect(isSafeContext("")).toBe(true);
    for (const bad of ["x'; drop table identity.users; --", "abc.def", "abc\n.0", `${"a".repeat(8)}.${"0".repeat(63)}'`]) expect(isSafeContext(bad)).toBe(false);
  });

  it("sets the context for the transaction only, so a pooled connection never carries it on", async () => {
    const t = await makeTenant();
    const u = await makeUser(t, "owner");
    const inside = await withTenant({ tenantId: t, userId: u, role: "owner" }, async (q) => (await q.query<{ t: string }>("select app.current_tenant()::text t")).rows[0].t);
    expect(inside).toBe(t);
    for (let i = 0; i < 5; i++) {
      const after = await withAnonymous(async (q) => (await q.query<{ t: string | null }>("select app.current_tenant()::text t")).rows[0].t);
      expect(after).toBeNull();
    }
  });
});
