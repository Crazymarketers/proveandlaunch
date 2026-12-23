import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as S from "@/products/launch/sales";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor, BusinessRole } from "@/platform/identity/permissions";
import { withPlatform } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/**
 * Extended roles in the sales app (migration 0072): sales managers and the sales co-admin see every seller's work,
 * reps see their own, and research and front desk can't open the sales app at all.
 */
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ok = <T>(r: S.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };

let t: string, lead: string;
const who: Partial<Record<BusinessRole, Actor>> = {};
const actor = async (role: BusinessRole): Promise<Actor> => ({ tenantId: t, userId: await makeUser(t, role), role });

beforeAll(async () => {
  t = await makeTenant();
  for (const r of ["owner", "sales", "sales_manager", "co_admin_sales", "research", "co_admin_research", "front_desk"] as const) who[r] = await actor(r);
  const tag = randomUUID().slice(0, 8);
  const co = (await db<{ id: string }>("insert into sales.companies(tenant_id, ref, name, industry) values ($1,$2,'Harbor Dental','Dental clinics') returning id", [t, "c-" + tag]))[0].id;
  const ct = (await db<{ id: string }>("insert into sales.contacts(tenant_id, company_id, ref, name) values ($1,$2,$3,'Ana Ruiz') returning id", [t, co, "p-" + tag]))[0].id;
  lead = (await db<{ id: string }>("insert into sales.leads(tenant_id, contact_id, company_id, owner_id, stage) values ($1,$2,$3,$4,'contacted') returning id", [t, ct, co, who.sales!.userId]))[0].id;
});

describe("sales managers and the sales co-admin see the team", () => {
  it.each(["sales_manager", "co_admin_sales"] as const)("%s sees a rep's lead in the pipeline, with its owner", async (role) => {
    const p = ok(await S.pipeline(who[role]!));
    const row = p.leads.find((l) => l.id === lead);
    expect(row).toBeTruthy();
    expect(row!.ownerName).toBe("Test sales");
  });
  it.each(["sales_manager", "co_admin_sales"] as const)("%s can open a rep's lead", async (role) => {
    expect(ok(await S.leadDetail(who[role]!, lead))?.lead.id).toBe(lead);
  });
  it("another rep still can't see it", async () => {
    const other = await actor("sales");
    expect(ok(await S.pipeline(other)).leads.some((l) => l.id === lead)).toBe(false);
    expect(ok(await S.leadDetail(other, lead))).toBeNull();
  });
  it("a sales manager can't reassign leads: that stays with the owner", async () => {
    await expect(S.reassignLead(who.sales_manager!, { ip: "203.0.113.7", userAgent: "vitest" }, { leadId: lead, to: who.sales_manager!.userId })).rejects.toThrow(ForbiddenError);
  });
});

describe("research and front desk never open the sales app", () => {
  it.each(["research", "co_admin_research", "front_desk"] as const)("%s is refused on the server", async (role) => {
    await expect(S.pipeline(who[role]!)).rejects.toThrow(ForbiddenError);
  });
});
