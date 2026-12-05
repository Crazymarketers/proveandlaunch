import { describe, it, expect, afterEach } from "vitest";
import { checkHealth, setHealthProbe } from "@/shared/observability/health";
import { GET, HEAD } from "@/app/api/health/route";

afterEach(() => setHealthProbe(null));

describe("health check (for uptime monitors)", () => {
  it("is ok when the database answers", async () => {
    expect(await checkHealth()).toEqual({ ok: true, database: "ok" });
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toMatchObject({ status: "ok", database: "ok" });
  });

  it("answers 503 when the database fails, without saying why", async () => {
    setHealthProbe(async () => { throw new Error("password authentication failed for user proveandlaunch_app at db.internal:5432"); });
    const res = await GET();
    expect(res.status).toBe(503);
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ status: "down", database: "down" });
    expect(text).not.toContain("proveandlaunch_app");
    expect(text).not.toContain("5432");
  });

  it("answers 503 when the database hangs, within the time limit", async () => {
    setHealthProbe(() => new Promise(() => {}));
    const t0 = Date.now();
    expect(await checkHealth({ timeoutMs: 50 })).toEqual({ ok: false, database: "down" });
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it("supports HEAD with no body", async () => {
    const res = await HEAD();
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
  });
});
