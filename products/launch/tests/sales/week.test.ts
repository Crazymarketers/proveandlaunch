import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as S from "@/products/launch/sales";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/** The sales overview's week (3.2): numbers per person, the team on the floor (owner only) and decisions. */
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ok = <T>(r: S.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
let t: string, owner: Actor, rep: Actor, rep2: Actor, mkt: Actor;

async function lead(ownerId: string) {
  const tag = randomUUID().slice(0, 8);
  const co = (await db<{ id: string }>("insert into sales.companies(tenant_id, ref, name, industry) values ($1,$2,'Acme','Software') returning id", [t, "co-" + tag]))[0].id;
  const ct = (await db<{ id: string }>("insert into sales.contacts(tenant_id, company_id, ref, name, title) values ($1,$2,$3,'Ana','Ops') returning id", [t, co, "p-" + tag]))[0].id;
  return (await db<{ id: string }>("insert into sales.leads(tenant_id, contact_id, company_id, owner_id, next_at) values ($1,$2,$3,$4, now() - interval '1 day') returning id", [t, ct, co, ownerId]))[0].id;
}
const act = (leadId: string, userId: string | null, kind: string, outcome: string | null, notes = "", daysAgo = 0) =>
  db("insert into sales.activities(tenant_id, lead_id, user_id, kind, outcome, notes, at) values ($1,$2,$3,$4,$5,$6, now() - make_interval(days => $7))", [t, leadId, userId, kind, outcome, notes, daysAgo]);

beforeAll(async () => {
  t = await makeTenant();
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  rep = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  rep2 = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  mkt = { userId: await makeUser(t, "marketing_lead"), tenantId: t, role: "marketing_lead" };
  const a = await lead(rep.userId), b = await lead(rep2.userId);
  await act(a, rep.userId, "call", "interested"); await act(a, rep.userId, "call", null); await act(a, rep.userId, "email", null);
  await act(a, null, "email", null, "Replied: yes please"); await act(a, rep.userId, "call", null, "", 9);
  await act(b, rep2.userId, "call", "not_now");
});

describe("weekOverview", () => {
  it("refuses marketing on the server", async () => {
    await expect(S.weekOverview(mkt)).rejects.toBeInstanceOf(ForbiddenError);
  });
  it("counts a salesperson's own work, against last week", async () => {
    const w = ok(await S.weekOverview(rep));
    expect(w.week).toMatchObject({ leadsAdded: 1, calls: 2, connects: 1, emails: 1, replies: 1 });
    expect(w.last.calls).toBe(1);
    expect(w.team.map((x) => x.id)).toEqual([rep.userId]);
    expect(w.decisions).toMatchObject({ replies: 1, overdue: 1 });
  });
  it("shows the owner the whole team on the floor", async () => {
    const w = ok(await S.weekOverview(owner));
    expect(w.week).toMatchObject({ leadsAdded: 2, calls: 3, connects: 2 });
    const r2 = w.team.find((x) => x.id === rep2.userId)!;
    expect(r2).toMatchObject({ callsToday: 1, connectsToday: 1, overdue: 1, open: 1 });
  });
});
