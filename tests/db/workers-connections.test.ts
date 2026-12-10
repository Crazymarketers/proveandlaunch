/**
 * On Cloudflare Workers a database connection belongs to the request that opened it. Reusing one from an earlier
 * request fails on its first query ("begin"), which showed up live as random 500s. These tests pin the rule that on
 * Workers every transaction opens its own connection and closes it when the transaction ends.
 */
import { describe, it, expect, afterEach } from "vitest";
import { withPlatform } from "@/shared/db/tenant";
import { PLATFORM_ACTOR } from "../helpers/fixtures";

const pidOf = (q: { query: (s: string) => Promise<{ rows: { pid: number }[] }> }) =>
  q.query("select pg_backend_pid() as pid").then((r) => r.rows[0].pid);

async function stillOpen(pid: number): Promise<boolean> {
  const r = await withPlatform(PLATFORM_ACTOR, (q) => q.query("select count(*)::int as n from pg_stat_activity where pid = $1", [pid]));
  return (r.rows[0] as { n: number }).n > 0;
}

async function waitClosed(pid: number): Promise<boolean> {
  for (let i = 0; i < 40; i++) {
    if (!(await stillOpen(pid))) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

afterEach(() => {
  globalThis.__dbOneConnectionPerTransaction = undefined;
});

describe("database connections on Cloudflare Workers", () => {
  it("every transaction gets its own connection, never one left over from another request", async () => {
    globalThis.__dbOneConnectionPerTransaction = true;
    const [a, b] = await Promise.all([withPlatform(PLATFORM_ACTOR, pidOf), withPlatform(PLATFORM_ACTOR, pidOf)]);
    const c = await withPlatform(PLATFORM_ACTOR, pidOf);
    expect(new Set([a, b, c]).size).toBe(3);
  });

  it("closes the connection when the transaction ends, also after an error", async () => {
    globalThis.__dbOneConnectionPerTransaction = true;
    const ok = await withPlatform(PLATFORM_ACTOR, pidOf);
    let failed = 0;
    await withPlatform(PLATFORM_ACTOR, async (q) => {
      failed = await pidOf(q);
      throw new Error("boom");
    }).catch(() => {});
    globalThis.__dbOneConnectionPerTransaction = undefined;
    expect(await waitClosed(ok)).toBe(true);
    expect(await waitClosed(failed)).toBe(true);
  });

  it("on Node the shared pool is still used, so connections are reused", async () => {
    const a = await withPlatform(PLATFORM_ACTOR, pidOf);
    const b = await withPlatform(PLATFORM_ACTOR, pidOf);
    expect(a).toBe(b);
  });
});
