import { describe, it, expect, beforeEach } from "vitest";
import { randomUUID } from "node:crypto";
import { POST, resetReportLimiter } from "@/app/api/ops/report/route";
import { resetProblemLimiter } from "@/platform/ops/problems";
import { withPlatform } from "@/shared/db/tenant";
import { PLATFORM_ACTOR } from "../../../tests/helpers/fixtures";

/** Error screens in people's browsers send a short report. Our own pages only, small, rate-limited and cleaned. */
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const send = (body: unknown, headers: Record<string, string> = {}) => POST(new Request("https://app.example/api/ops/report", {
  method: "POST", headers: { origin: "https://app.example", host: "app.example", "content-type": "application/json", "cf-connecting-ip": "203.0.113.9", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) }));

beforeEach(() => { resetReportLimiter(); resetProblemLimiter(); });

describe("browser error reports", () => {
  it("records a cleaned browser problem", async () => {
    const area = `/sales/leads/${randomUUID()}?email=ada@harbor.example`;
    expect((await send({ errorType: "TypeError", message: "x is undefined for ada@harbor.example", area, digest: "123" })).status).toBe(204);
    const rows = await db("select source, area, message from ops.problems where area like '/sales/leads/%' and source = 'browser'");
    expect(rows.length).toBeGreaterThan(0);
    expect(JSON.stringify(rows)).not.toContain("ada@harbor");
  });
  it("refuses other sites", async () => {
    expect((await send({ message: "x" }, { origin: "https://evil.example" })).status).toBe(403);
  });
  it("refuses big reports", async () => {
    expect((await send({ message: "x".repeat(5000) })).status).toBe(413);
  });
  it("refuses bad input", async () => {
    expect((await send("not json")).status).toBe(400);
  });
  it("stops taking new browser problems after 100 in an hour", async () => {
    await db("update ops.problems set first_seen = now() - interval '2 hours' where source = 'browser'");
    for (let i = 0; i < 110; i++) { resetReportLimiter(); resetProblemLimiter(); await send({ message: `flood ${"abcdefghij"[i % 10]}${"abcdefghijk"[Math.floor(i / 10)]}`, area: "/flood" }); }
    expect((await db("select count(*)::int n from ops.problems where source = 'browser' and area = '/flood'"))[0].n).toBe(100);
    await db("update ops.problems set first_seen = now() - interval '2 hours' where source = 'browser'"); // leave room for other tests
  });
  it("limits each address to 10 reports a minute", async () => {
    for (let i = 0; i < 10; i++) expect((await send({ message: `m${i}`, area: "/a" })).status).toBe(204);
    expect((await send({ message: "m", area: "/a" })).status).toBe(429);
  });
});
