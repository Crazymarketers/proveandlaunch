import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as S from "@/products/launch/sales";
import * as AI from "@/platform/ai";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/** Conversations (3.10, 3.11): the call history, limited to a salesperson's own calls; the owner sees the team's. */
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ok = <T>(r: S.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };

let t: string, owner: Actor, rep: Actor, rep2: Actor, mkt: Actor, outsider: Actor;

async function lead(tenant: string, ownerId: string, name: string) {
  const tag = randomUUID().slice(0, 8);
  const co = (await db<{ id: string }>("insert into sales.companies(tenant_id, ref, name, industry) values ($1,$2,'Acme','Software') returning id", [tenant, "co-" + tag]))[0].id;
  const ct = (await db<{ id: string }>("insert into sales.contacts(tenant_id, company_id, ref, name, title) values ($1,$2,$3,$4,'Ops lead') returning id", [tenant, co, "p-" + tag, name]))[0].id;
  return (await db<{ id: string }>("insert into sales.leads(tenant_id, contact_id, company_id, owner_id) values ($1,$2,$3,$4) returning id", [tenant, ct, co, ownerId]))[0].id;
}
const call = async (tenant: string, leadId: string, userId: string, secs = 125) =>
  (await db<{ id: string }>(`insert into integrations.calls(tenant_id, lead_id, user_id, provider_key, external_id, status, answered_at, ended_at, duration_sec, peer_masked)
    values ($1,$2,$3,'mock',$4,'completed',now(),now(),$5,'+1555•••12') returning id`, [tenant, leadId, userId, "x-" + randomUUID(), secs]))[0].id;

beforeAll(async () => {
  t = await makeTenant();
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  rep = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  rep2 = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  mkt = { userId: await makeUser(t, "marketing_lead"), tenantId: t, role: "marketing_lead" };
  const o = await makeTenant();
  outsider = { userId: await makeUser(o, "sales"), tenantId: o, role: "sales" };
});

describe("Conversations", () => {
  it("refuses people outside sales, on the server", async () => {
    await expect(S.conversations(mkt)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(S.phoneSystem(mkt)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(AI.callSummariesFor(mkt, [])).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("shows a salesperson their own calls, the owner the team's, and no other business", async () => {
    const mine = await call(t, await lead(t, rep.userId, "Meera Shah"), rep.userId);
    const theirs = await call(t, await lead(t, rep2.userId, "Ben Carter"), rep2.userId, 0);
    const forRep = ok(await S.conversations(rep));
    expect(forRep.map((c) => c.id)).toEqual([mine]);
    expect(forRep[0]).toMatchObject({ name: "Meera Shah", rep: "You", length: "02:05", outcome: "Connected", recording: "not_recorded" });
    const team = ok(await S.conversations(owner)).map((c) => c.id);
    expect(team).toEqual(expect.arrayContaining([mine, theirs]));
    expect(ok(await S.conversations(owner, { mine: true }))).toEqual([]);
    expect(ok(await S.conversation(rep, theirs))).toBeNull();
    expect(ok(await S.conversation(owner, theirs))).toMatchObject({ name: "Ben Carter" });
    expect(ok(await S.conversation(outsider, mine))).toBeNull();
    expect(ok(await S.conversations(outsider))).toEqual([]);
    expect(JSON.stringify(forRep)).not.toMatch(/mock|Telnyx|RingCentral/i);
  });

  it("says whether the phone system is ready, without naming the provider", async () => {
    expect(ok(await S.phoneSystem(rep))).toMatchObject({ ready: false, demo: false });
    await db("insert into integrations.phone_numbers(tenant_id, provider_key, external_id, e164, locality, status, texting, monthly_credits, ordered_by) values ($1,'mock','n-1','+15550100100','Demo','active','unregistered',0,$2)", [t, owner.userId]);
    expect(ok(await S.phoneSystem(rep))).toMatchObject({ ready: true, demo: true });
  });
});
