import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as B from "@/platform/business/commands";
import { activity, personWork } from "@/platform/business/overview";
import { ForbiddenError } from "@/platform/identity/errors";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../tests/helpers/fixtures";
import type { Actor } from "@/platform/identity/permissions";

/**
 * The owner sees what each person in their business does (asked for 2026-12-20): every role is on Activity, one person
 * can be picked, their last 30 days are counted on Team → person, and the list downloads as CSV. Isolation and
 * permission first: only the owner, only their own business, and the download is audited.
 */

const meta = { ip: "203.0.113.41", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
let t: string, other: string, owner: Actor, manager: string, rep: Actor, otherOwner: Actor, stranger: string;
const asOwner = <T>(fn: Parameters<typeof withTenant<T>>[1]) => withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, fn);

beforeAll(async () => {
  t = await makeTenant("Work Co " + randomUUID().slice(0, 4));
  other = await makeTenant("Other Work " + randomUUID().slice(0, 4));
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  manager = await makeUser(t, "sales_manager");
  rep = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  otherOwner = { userId: await makeUser(other, "owner"), tenantId: other, role: "owner" };
  stranger = await makeUser(other, "sales");
  await db(`insert into platform.audit_log(tenant_id, actor_user_id, actor_role, action, metadata) values
    ($1, $2, 'sales_manager', 'call.started', '{"label":"Called Ada"}'),
    ($1, $2, 'sales_manager', 'text.sent', '{"label":"Texted Ada"}'),
    ($1, $2, 'sales_manager', 'text.sent', '{"label":"=HYPERLINK(\\"x\\")"}'),
    ($1, $2, 'sales_manager', 'lead.stage_changed', '{"label":"Moved Ada to Won"}'),
    ($1, $3, 'sales', 'call.started', '{"label":"Called Bo"}'),
    ($4, $5, 'sales', 'call.started', '{"label":"Other business call"}')`, [t, manager, rep.userId, other, stranger]);
  await db("insert into platform.audit_log(tenant_id, actor_user_id, actor_role, action, at, metadata) values ($1, $2, 'sales_manager', 'call.started', now() - interval '40 days', '{\"label\":\"Old call\"}')", [t, manager]);
});

describe("owner sees every person's work", () => {
  it("includes every role, not just the first four (sales managers were missing)", async () => {
    const rows = await asOwner((q) => activity(q, t));
    expect(rows.map((r) => r.action)).toEqual(expect.arrayContaining(["Called Ada", "Texted Ada", "Called Bo"]));
    expect(rows.map((r) => r.action)).not.toContain("Other business call");
  });

  it("narrows to one person and a period in SQL", async () => {
    const rows = await asOwner((q) => activity(q, t, { who: manager, days: 30 }));
    expect(rows.every((r) => r.whoId === manager)).toBe(true);
    expect(rows.map((r) => r.action)).not.toContain("Old call");
    expect(rows).toHaveLength(4);
  });

  it("counts a person's last 30 days by kind", async () => {
    const w = await asOwner((q) => personWork(q, t, manager, 30));
    expect(w).toMatchObject({ calls: 1, texts: 2, other: 1, emails: 0 });
    expect(w.lastAt).toBeInstanceOf(Date);
  });

  it("never counts another business's person, even by id", async () => {
    const w = await asOwner((q) => personWork(q, t, stranger, 30));
    expect(w).toMatchObject({ calls: 0, texts: 0, other: 0, lastAt: null });
    const rows = await asOwner((q) => activity(q, other, { who: stranger }));
    expect(rows).toEqual([]);
  });
});

describe("downloading activity", () => {
  it("is owner-only on the server", async () => {
    await expect(B.exportActivity(rep, meta, {})).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("can't name someone from another business", async () => {
    expect(await B.exportActivity(otherOwner, meta, { who: manager })).toEqual({ ok: false, error: "That person isn’t in your business." });
  });

  it("downloads one person's work as formula-safe CSV and audits it", async () => {
    const r = await B.exportActivity(owner, meta, { who: manager, days: 30 });
    expect(r.ok).toBe(true);
    const csv = String((r as unknown as { data: { csv: string } }).data.csv);
    expect(csv.split("\n")[0]).toBe('"When (UTC)","Who","What","Detail"');
    expect(csv).toContain('"Called Ada"');
    expect(csv).toContain(`"'=HYPERLINK(""x"")"`);
    expect(csv).not.toContain("Called Bo");
    const a = (await db<{ metadata: { label: string; after: string } }>("select metadata from platform.audit_log where tenant_id = $1 and action = 'activity.exported' order by id desc limit 1", [t]))[0];
    expect(a.metadata.label).toMatch(/Activity downloaded · Test sales_manager · last 30 days/);
    expect(a.metadata.after).toBe("4");
  });
});

describe("SMS sends count as their own kind of work", () => {
  it("counts each SMS campaign a person started from the SMS area", async () => {
    await db("insert into platform.audit_log(tenant_id, actor_user_id, actor_role, action, metadata) values ($1, $2, 'sales', 'sms.campaign_started', '{}')", [t, rep.userId]);
    const w = await asOwner((q) => personWork(q, t, rep.userId, 30));
    expect(w).toMatchObject({ calls: 1, smsSends: 1, texts: 0, other: 0 });
  });
});
