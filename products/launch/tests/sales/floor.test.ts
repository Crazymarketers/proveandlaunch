import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as S from "@/products/launch/sales";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/** The Sales Floor queue (3.5): rule-based priority, tabs, and a salesperson limited to their own leads. */
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ok = <T>(r: S.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };

let t: string, owner: Actor, rep: Actor, rep2: Actor, mkt: Actor, outsider: Actor;

async function lead(tenant: string, ownerId: string, o: { phone?: string | null; signal?: boolean; name?: string } = {}) {
  const tag = randomUUID().slice(0, 8);
  const signals = o.signal ? JSON.stringify([{ kind: "hiring", text: "Hiring 3 engineers", when: new Date().toISOString() }]) : "[]";
  const co = (await db<{ id: string }>("insert into sales.companies(tenant_id, ref, name, industry, signals) values ($1,$2,'Acme','Software',$3::jsonb) returning id", [tenant, "co-" + tag, signals]))[0].id;
  const ct = (await db<{ id: string }>("insert into sales.contacts(tenant_id, company_id, ref, name, title, email, phone, verified) values ($1,$2,$3,$4,'Ops lead',$5,$6,true) returning id",
    [tenant, co, "p-" + tag, o.name ?? "Lee Park", `${tag}@acme-prospect.com`, o.phone === undefined ? "+15550101234" : o.phone]))[0].id;
  return (await db<{ id: string }>("insert into sales.leads(tenant_id, contact_id, company_id, owner_id) values ($1,$2,$3,$4) returning id", [tenant, ct, co, ownerId]))[0].id;
}

beforeAll(async () => {
  t = await makeTenant();
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  rep = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  rep2 = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  mkt = { userId: await makeUser(t, "marketing_lead"), tenantId: t, role: "marketing_lead" };
  const o = await makeTenant();
  outsider = { userId: await makeUser(o, "sales"), tenantId: o, role: "sales" };
});

describe("Sales Floor", () => {
  it("refuses people outside sales, on the server", async () => {
    await expect(S.floor(mkt)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("ranks a fresh signal with a phone above an untouched lead with no number, and explains why", async () => {
    const hot = await lead(t, rep.userId, { signal: true, name: "Hot Lead" });
    const cold = await lead(t, rep.userId, { phone: null, name: "Cold Lead" });
    const f = ok(await S.floor(rep));
    const h = f.leads.find((l) => l.id === hot)!, c = f.leads.find((l) => l.id === cold)!;
    expect(h.score).toBeGreaterThan(c.score);
    expect(h.why).toMatch(/fresh signal/);
    expect(h.tabs).toEqual(expect.arrayContaining(["ready", "new", "mine"]));
    expect(c.tabs).toContain("enriching");
    expect(c.why).toMatch(/no callable number/);
  });

  it("shows a salesperson only their own leads, the owner the team's (with Unassigned), and no other business", async () => {
    const theirs = await lead(t, rep2.userId);
    const ownerHeld = await lead(t, owner.userId);
    expect(ok(await S.floor(rep)).leads.map((l) => l.id)).not.toContain(theirs);
    const all = ok(await S.floor(owner));
    expect(all.leads.map((l) => l.id)).toEqual(expect.arrayContaining([theirs, ownerHeld]));
    expect(all.leads.find((l) => l.id === ownerHeld)!.tabs).toContain("unassigned");
    expect(all.sellers.map((s) => s.id)).toEqual(expect.arrayContaining([rep.userId, rep2.userId]));
    expect(ok(await S.floor(outsider)).leads).toEqual([]);
  });

  it("puts a reply waiting and a follow-up due into the score", () => {
    const base = { signals: [], lastReplyAt: null, lastTouchAt: new Date(), lastOutcome: null, nextAt: null, phone: "+15550100000", phoneDnc: false, createdAt: new Date() } as unknown as Parameters<typeof S.priority>[0];
    const plain = S.priority(base).score;
    const waiting = S.priority({ ...base, lastReplyAt: new Date(Date.now() + 1000), nextAt: new Date() }).score;
    expect(waiting).toBeGreaterThan(plain);
    expect(S.priority({ ...base, lastOutcome: "wrong_fit" }).score).toBeLessThan(plain);
  });
});
