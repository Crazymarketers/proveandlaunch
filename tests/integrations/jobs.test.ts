import { describe, it, expect, afterEach } from "vitest";
import { withPlatform } from "@/shared/db/tenant";
import { drain, enqueue, setRuntimeClock } from "@/modules/integrations/runtime";
import { PLATFORM_ACTOR } from "../helpers/fixtures";

const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);

afterEach(() => setRuntimeClock());

describe("job queue timing", () => {
  it("a job queued for now is due straight away, even when the app's clock runs ahead of the database's", async () => {
    await db("update integrations.jobs set status = 'done' where status = 'queued'");
    // App servers and the database never share a clock exactly (Docker, Workers vs Supabase). Exaggerate the gap.
    setRuntimeClock({ now: () => Date.now() + 5_000 });
    await withPlatform(PLATFORM_ACTOR, (q) => enqueue(q, { providerKey: "clock-test", operation: "noop", maxAttempts: 1 }));
    let ran = 0;
    expect(await drain({ noop: async () => { ran++; } })).toEqual({ done: 1, failed: 0 });
    expect(ran).toBe(1);
  });

  it("still honours an explicit run-after time", async () => {
    await db("update integrations.jobs set status = 'done' where status = 'queued'");
    await withPlatform(PLATFORM_ACTOR, (q) => enqueue(q, { providerKey: "clock-test", operation: "noop", runAfter: new Date(Date.now() + 60_000) }));
    expect(await drain({ noop: async () => {} })).toEqual({ done: 0, failed: 0 });
    await db("update integrations.jobs set status = 'done' where status = 'queued'");
  });
});
