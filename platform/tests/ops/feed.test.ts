import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import { GET, POST } from "@/app/api/ops/feed/route";
import { recordProblem, resetProblemLimiter } from "@/platform/ops/problems";
import { withPlatform } from "@/shared/db/tenant";
import { PLATFORM_ACTOR } from "../../../tests/helpers/fixtures";

/**
 * The fixer's feed: the only way the scheduled fixer reaches the problem list. Its own token, cleaned fields only, and
 * it can only move a problem along the fix steps (never read anything else, never change anything else).
 */
const TOKEN = "t".repeat(48);
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const get = (token?: string) => GET(new Request("https://app.example/api/ops/feed", { headers: token ? { authorization: `Bearer ${token}` } : {} }));
const post = (body: unknown, token = TOKEN) => POST(new Request("https://app.example/api/ops/feed", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) }));
const uniq = () => "u" + randomUUID().slice(0, 8); // never all digits: those are blanked as ids

async function problem(source: "server" | "browser" = "server", msg = "Cannot read properties of undefined") {
  const area = `/feed/${uniq()}`;
  await recordProblem({ source, area, error: new TypeError(msg) });
  return (await db("select id from ops.problems where area = $1", [area]))[0].id as string;
}

beforeEach(async () => {
  resetProblemLimiter();
  process.env.WATCH_FEED_TOKEN = TOKEN;
  // a clean queue each test: park everything already there
  await db("update ops.problems set status = 'ignored', fix_merged_at = null");
});
afterEach(() => { delete process.env.WATCH_FEED_TOKEN; });

describe("fixer feed: who may call it", () => {
  it("refuses a missing or wrong token", async () => {
    expect((await get()).status).toBe(401);
    expect((await get("x".repeat(48))).status).toBe(401);
  });
  it("is switched off while the token is unset or too short", async () => {
    delete process.env.WATCH_FEED_TOKEN;
    expect((await get(TOKEN)).status).toBe(401);
    process.env.WATCH_FEED_TOKEN = "short";
    expect((await get("short")).status).toBe(401);
  });
});

describe("fixer feed: what it hands out", () => {
  it("lists open code problems only, most frequent first, never cached", async () => {
    const a = await problem();
    await recordProblem({ source: "server", area: `/feed/${uniq()}`, error: new Error("STRIPE_SECRET_KEY is not set") }); // needs a person
    const res = await get(TOKEN);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");
    const body = await res.json();
    expect(body.problems.map((p: { id: string }) => p.id)).toEqual([a]);
    expect(Object.keys(body.problems[0]).sort()).toEqual(["area", "autoMergeAllowed", "count", "errorType", "firstSeen", "id", "lastSeen", "message", "regressions", "source", "stack"].sort());
    expect(body.mergesLeftToday).toBe(3);
  });

  it("never lets a fix for a browser-reported error merge itself (anyone can send those)", async () => {
    await problem("browser");
    const body = await (await get(TOKEN)).json();
    expect(body.problems[0].autoMergeAllowed).toBe(false);
  });
});

describe("fixer feed: moving a problem along", () => {
  it("records the steps of a fix, audits each, and tells the super admin when one goes live", async () => {
    const id = await problem();
    expect((await post({ id, action: "fixing" })).status).toBe(200);
    expect((await post({ id, action: "pr_opened", pr: 123 })).status).toBe(200);
    expect((await post({ id, action: "merged", pr: 123, note: "Guarded a missing company name" })).status).toBe(200);
    const [r] = await db("select status, fix_pr, fix_merged_at, fix_note from ops.problems where id = $1", [id]);
    expect(r).toMatchObject({ status: "fix_merged", fix_pr: 123, fix_note: "Guarded a missing company name" });
    expect(r.fix_merged_at).not.toBeNull();
    const actions = (await db("select action from platform.audit_log where target_id = $1 order by id", [id])).map((x) => x.action);
    expect(actions).toEqual(["ops.fix_fixing", "ops.fix_pr_opened", "ops.fix_merged"]);
    const alert = await db("select severity, summary from admin.security_alerts where kind = 'auto_fix' and detail->>'ref' = $1", ["merged:123"]);
    expect(alert).toHaveLength(1);
    expect(alert[0].summary).toMatch(/went live/i);
    expect((await (await get(TOKEN)).json()).mergesLeftToday).toBe(2);
  });

  it("puts a rolled-back fix in front of a person with a high alert", async () => {
    const id = await problem();
    await post({ id, action: "pr_opened", pr: 7 });
    await post({ id, action: "merged", pr: 7 });
    expect((await post({ id, action: "reverted", pr: 8, note: "Errors went up after deploy" })).status).toBe(200);
    expect((await db("select status from ops.problems where id = $1", [id]))[0].status).toBe("needs_person");
    expect(await db("select severity from admin.security_alerts where kind = 'auto_fix' and detail->>'ref' = $1", ["reverted:8"])).toEqual([{ severity: "high" }]);
  });

  it("refuses steps out of order, unknown problems and bad input", async () => {
    const id = await problem();
    expect((await post({ id, action: "merged", pr: 5 })).status).toBe(409);
    expect((await post({ id: randomUUID(), action: "fixing" })).status).toBe(404);
    expect((await post({ id, action: "pr_opened" })).status).toBe(400);
    expect((await post({ id, action: "delete" })).status).toBe(400);
    expect((await post({ id: "nope", action: "fixing" })).status).toBe(400);
    expect((await post({ id, action: "fixing" }, "x".repeat(48))).status).toBe(401);
  });

  it("hands a problem to a person, with or without a fix PR", async () => {
    const id = await problem();
    expect((await post({ id, action: "needs_person", note: "Needs the RECORDINGS_ENCRYPTION_KEY secret" })).status).toBe(200);
    expect(await db("select severity from admin.security_alerts where kind = 'auto_fix' and detail->>'ref' = $1", [`needs:${id}:fixer`])).toEqual([{ severity: "medium" }]);
  });

  it("cleans the fixer's note", async () => {
    const id = await problem();
    await post({ id, action: "not_a_bug", note: "Only ada@harbor.example hit it " + "x".repeat(400) });
    const [r] = await db("select status, fix_note from ops.problems where id = $1", [id]);
    expect(r.status).toBe("not_a_bug");
    expect(r.fix_note).not.toContain("ada@harbor");
    expect(String(r.fix_note).length).toBeLessThanOrEqual(300);
  });

  it("hands a problem back to the queue when a fix attempt stalls", async () => {
    const id = await problem();
    await post({ id, action: "fixing" });
    expect((await (await get(TOKEN)).json()).problems).toEqual([]);
    await db("update ops.problems set status_changed_at = now() - interval '7 hours' where id = $1", [id]);
    expect((await (await get(TOKEN)).json()).problems.map((p: { id: string }) => p.id)).toEqual([id]);
  });

  it("lists live fixes still being watched, flagging any that came back", async () => {
    const id = await problem();
    await post({ id, action: "pr_opened", pr: 31 });
    await post({ id, action: "merged", pr: 31 });
    const body = await (await get(TOKEN)).json();
    expect(body.watching).toEqual([expect.objectContaining({ id, pr: 31, cameBack: false })]);
    expect((await post({ id, action: "fixed" })).status).toBe(409); // watched for a day first
    await db("update ops.problems set fix_merged_at = now() - interval '25 hours', last_seen = now() - interval '26 hours' where id = $1", [id]);
    expect((await (await get(TOKEN)).json()).watching[0].readyToClose).toBe(true);
    expect((await post({ id, action: "fixed" })).status).toBe(200);
  });
});
