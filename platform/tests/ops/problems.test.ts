import { describe, it, expect, beforeEach } from "vitest";
import { randomUUID } from "node:crypto";
import { recordProblem, listProblems, resetProblemLimiter } from "@/platform/ops/problems";
import { setProblemStatus } from "@/platform/ops/commands";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, STAFF_ACTOR, makeTenant, makeUser } from "../../../tests/helpers/fixtures";

/** The problem list: errors caught while people use the app, grouped, cleaned, sorted and kept platform-only. */
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const meta = { ip: "127.0.0.1", userAgent: "vitest" };
const uniq = () => "u" + randomUUID().slice(0, 8); // never all digits: those are blanked as ids
const rowFor = async (area: string) => (await db<Record<string, unknown>>("select * from ops.problems where area = $1", [area]));

beforeEach(() => resetProblemLimiter());

describe("recording problems", () => {
  it("groups repeats of one error into one problem with a count", async () => {
    const area = `/sales/leads/${uniq()}`;
    for (let i = 0; i < 3; i++) await recordProblem({ source: "server", area, error: new TypeError(`Cannot read lead ${randomUUID()} (row ${i + 10})`) });
    const rows = await rowFor(area);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ count: 3, sort: "claude_fix", status: "open", error_type: "TypeError", source: "server" });
  });

  it("never stores personal data or keys", async () => {
    const area = `/console/${uniq()}`;
    await recordProblem({ source: "job", area, error: new Error(`Mail to ada@harbor.example failed with key sk_live_abcdefghijk and "Harbor Dental"`) });
    const [r] = await rowFor(area);
    expect(JSON.stringify(r)).not.toMatch(/ada@harbor|sk_live_abc|Harbor Dental/);
  });

  it("never throws, even for odd input", async () => {
    await expect(recordProblem({ source: "server", area: undefined, error: { toString() { throw new Error("nope"); } } })).resolves.toBeUndefined();
    await expect(recordProblem({ source: "server", area: "/x", error: null })).resolves.toBeUndefined();
  });

  it("tells the super admin at once about a problem only they can fix", async () => {
    const area = `/marketing/research/${uniq()}`;
    await recordProblem({ source: "server", area, error: new Error("RECORDINGS_ENCRYPTION_KEY is not set") });
    await recordProblem({ source: "server", area, error: new Error("RECORDINGS_ENCRYPTION_KEY is not set") });
    const [r] = await rowFor(area);
    expect(r.sort).toBe("needs_you");
    const alerts = await db("select severity, summary from admin.security_alerts where kind = 'app_error' and detail->>'ref' = $1", [`needs:${r.id}`]);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].summary).toContain("RECORDINGS_ENCRYPTION_KEY");
  });

  it("watches a network blip, and hands it to Claude once it keeps coming back", async () => {
    const area = `/api/x/${uniq()}`;
    await recordProblem({ source: "job", area, error: new Error("fetch failed") });
    expect((await rowFor(area))[0].sort).toBe("watch");
    for (let i = 0; i < 4; i++) await recordProblem({ source: "job", area, error: new Error("fetch failed") });
    expect((await rowFor(area))[0].sort).toBe("claude_fix");
  });

  it("raises one alert when a problem spikes past 50 in an hour", async () => {
    const area = `/sales/pipeline/${uniq()}`;
    for (let i = 0; i < 52; i++) await recordProblem({ source: "server", area, error: new RangeError("Invalid time value") });
    const [r] = await rowFor(area);
    expect(r.hour_count).toBe(52);
    expect(await db("select 1 from admin.security_alerts where kind = 'app_error' and detail->>'ref' like $1", [`spike:${r.id}:%`])).toHaveLength(1);
  });

  it("reopens a problem whose fix went live but didn't hold, and says so", async () => {
    const area = `/sales/calls/${uniq()}`;
    await recordProblem({ source: "server", area, error: new TypeError("x is undefined") });
    const [r] = await rowFor(area);
    await db("update ops.problems set status = 'fix_merged', fix_pr = 99, fix_merged_at = now() where id = $1", [r.id]);
    await recordProblem({ source: "server", area, error: new TypeError("x is undefined") });
    const [after] = await rowFor(area);
    expect(after).toMatchObject({ status: "open", regressions: 1 });
    expect(await db("select severity from admin.security_alerts where kind = 'auto_fix' and detail->>'ref' = $1", [`regressed:${r.id}:1`])).toEqual([{ severity: "high" }]);
  });

  it("keeps a problem marked not-a-bug closed when it repeats", async () => {
    const area = `/x/${uniq()}`;
    await recordProblem({ source: "server", area, error: new Error("boom") });
    await db("update ops.problems set status = 'not_a_bug' where area = $1", [area]);
    await recordProblem({ source: "server", area, error: new Error("boom") });
    expect((await rowFor(area))[0]).toMatchObject({ status: "not_a_bug", count: 2 });
  });

  it("caps writes per minute so an error loop can't flood the database", async () => {
    const area = `/loop/${uniq()}`;
    for (let i = 0; i < 70; i++) await recordProblem({ source: "server", area, error: new Error("loop") });
    expect((await rowFor(area))[0].count).toBe(60);
  });
});

describe("who can see and change the problem list", () => {
  it("is invisible to businesses", async () => {
    await recordProblem({ source: "server", area: `/y/${uniq()}`, error: new Error("boom") });
    const t = await makeTenant();
    const owner = await makeUser(t, "owner");
    const rows = await withTenant({ tenantId: t, userId: owner, role: "owner" }, async (q) => (await q.query("select * from ops.problems")).rows);
    expect(rows).toEqual([]);
  });

  it("is listed for platform staff with Needs-you problems first", async () => {
    await recordProblem({ source: "server", area: `/z/${uniq()}`, error: new Error("STRIPE_SECRET_KEY is not set") });
    const list = await withPlatform(STAFF_ACTOR, (q) => listProblems(q));
    expect(list.length).toBeGreaterThan(0);
    expect(list[0].sort).toBe("needs_you");
    expect(list[0]).not.toHaveProperty("fingerprint");
  });

  it("lets the super admin stop or restart automatic fixing for one problem, with an audit entry", async () => {
    const area = `/q/${uniq()}`;
    await recordProblem({ source: "server", area, error: new Error("boom") });
    const [r] = await rowFor(area);
    const admin = { userId: STAFF_ACTOR.userId, tenantId: null, role: "super_admin" as const };
    expect(await setProblemStatus(admin, meta, { id: r.id as string, to: "ignored", reason: "Known, harmless" })).toMatchObject({ ok: true });
    expect((await rowFor(area))[0].status).toBe("ignored");
    expect(await db("select reason from platform.audit_log where action = 'ops.problem_ignored' and target_id = $1", [r.id])).toEqual([{ reason: "Known, harmless" }]);
    expect(await setProblemStatus(admin, meta, { id: r.id as string, to: "open" })).toMatchObject({ ok: true });
    expect((await rowFor(area))[0].status).toBe("open");
  });

  it("refuses everyone but the super admin, on the server", async () => {
    const t = await makeTenant();
    const owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" as const };
    await expect(setProblemStatus(owner, meta, { id: randomUUID(), to: "ignored", reason: "x" })).rejects.toThrow();
  });
});

describe("where problems come from", () => {
  it("records every uncaught server error under its route pattern", async () => {
    const { onRequestError } = await import("@/instrumentation");
    const route = `/sales/leads/[id]/${uniq()}`;
    await onRequestError(Object.assign(new TypeError("Cannot read properties of null (reading 'company')"), { digest: "77" }),
      { path: "/sales/leads/123?x=1", method: "GET", headers: { cookie: "s=secret" } }, { routerKind: "App Router", routePath: route, routeType: "render" });
    const [r] = await rowFor(route);
    expect(r).toMatchObject({ source: "server", error_type: "TypeError", sort: "claude_fix" });
    expect(JSON.stringify(r)).not.toContain("secret");
  });
});
