import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import { team } from "@/platform/business/overview";
import { partners } from "@/platform/admin/console";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser, oneAtATime, seedPriceBook } from "../helpers/fixtures";

let t: string, owner: string;
beforeAll(async () => {
  await seedPriceBook();
  t = await makeTenant("Serial Co " + randomUUID().slice(0, 4));
  owner = await makeUser(t, "owner");
  for (let i = 0; i < 5; i++) await makeUser(t, "sales");
  await withPlatform(PLATFORM_ACTOR, (q) => q.query("insert into integrations.providers(key, display_name, category) values ('Apollo','Apollo','contacts'), ('Lusha','Lusha','contacts') on conflict do nothing"));
});

describe("one query at a time on a connection", () => {
  it("the Team screen loads everyone's email without overlapping queries", async () => {
    const r = await withTenant({ tenantId: t, userId: owner, role: "owner" }, async (q) => {
      const g = oneAtATime(q);
      const out = await team(g, t);
      return { out, overlaps: g.overlaps };
    });
    expect(r.overlaps).toBe(0);
    expect(r.out.rows.filter((x) => x.kind === "user")).toHaveLength(6);
    expect(r.out.rows.every((x) => x.email.includes("@"))).toBe(true);
  });

  it("the Integrations screen loads provider health without overlapping queries", async () => {
    const overlaps = await withPlatform(PLATFORM_ACTOR, async (q) => {
      const g = oneAtATime(q);
      await partners(g);
      return g.overlaps;
    });
    expect(overlaps).toBe(0);
  });
});
