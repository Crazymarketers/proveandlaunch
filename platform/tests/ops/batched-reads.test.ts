import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { statsFor, statsSummaryMany } from "@/products/prove/learning/aggregate";
import { providerHealth, providerHealthMany } from "@/platform/integrations/live";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { asOwner, makeTenant, makeUser, PLATFORM_ACTOR } from "../../../tests/helpers/fixtures";

/**
 * Speed sweep 2026-12-07: screens that ran a few queries per experiment or per partner now read them all at once. The
 * batched readers must give exactly the numbers the one-at-a-time readers give.
 */
describe("batched reads give the same numbers", () => {
  it("statsSummaryMany matches statsFor for every experiment", async () => {
    const t = await makeTenant();
    const u = await makeUser(t, "owner");
    const exps = [randomUUID(), randomUUID(), randomUUID()];
    const kinds = ["call_made", "email_replied", "meeting_booked", "deal_won", "outcome_tagged", "email_sent"];
    let ev = Math.floor(Math.random() * 1e9);
    for (const [i, e] of exps.slice(0, 2).entries()) {
      for (let n = 0; n < 12 + i * 5; n++) {
        const lead = randomUUID();
        for (const k of kinds.slice(0, (n % kinds.length) + 1))
          await asOwner(`insert into learning.signals(tenant_id, event_id, experiment_id, lead_id, kind, outcome, value_cents, segment, at)
            values ($1, $2, $3, $4, $5, $6, $7, $8, now() - make_interval(mins => $9))`,
            [t, ev++, e, lead, k, k === "outcome_tagged" ? (n % 2 ? "interested" : "too_expensive") : null, k === "deal_won" ? 1000 * n : null, n % 3 ? "A" : "B", n]);
      }
    }
    const ctx = { tenantId: t, userId: u, role: "owner" as const };
    const many = await withTenant(ctx, (q) => statsSummaryMany(q, t, exps));
    for (const e of exps) {
      const one = await withTenant(ctx, (q) => statsFor(q, t, e));
      expect(many.get(e)).toEqual({ leads: one.leads, contacted: one.contacted, positive: one.positive, meetings: one.meetings, dealsWon: one.dealsWon,
        revenueCents: one.revenueCents, tagged: one.tagged, lastSignalAt: one.lastSignalAt });
    }
    expect(many.get(exps[2])!.leads).toBe(0);
  });

  it("providerHealthMany matches providerHealth for every partner", async () => {
    const keys = await withPlatform(PLATFORM_ACTOR, async (q) => (await q.query<{ key: string; id: string }>("select key, id from integrations.providers order by sort limit 6")).rows);
    for (const [i, p] of keys.entries())
      for (let n = 0; n < 3 + i; n++)
        await asOwner("insert into integrations.provider_calls(provider_id, operation, result, duration_ms, error) values ($1, 'test', $2, $3, $4)",
          [p.id, n % 3 === 0 ? "error" : "ok", 100 + n, n % 3 === 0 ? `boom ${n}` : null]);
    const list = [...keys.map((k) => k.key), "no_such_partner"];
    const many = await withPlatform(PLATFORM_ACTOR, (q) => providerHealthMany(q, list));
    for (const k of list) expect(many.get(k)).toEqual(await withPlatform(PLATFORM_ACTOR, (q) => providerHealth(q, k)));
    // Each partner's own errors, newest first, at most eight, and never another partner's.
    for (const [i, p] of keys.entries()) {
      const h = many.get(p.key)!;
      expect(h.recentErrors.length).toBeLessThanOrEqual(8);
      const mine = h.recentErrors.filter((e) => e.error.startsWith("boom")).map((e) => e.error);
      expect(mine.length).toBe(Math.ceil((3 + i) / 3));
      expect(h.errors24h).toBeGreaterThanOrEqual(mine.length);
    }
    expect(many.get("no_such_partner")!.balance.label).toBe("Not connected");
  });
});
