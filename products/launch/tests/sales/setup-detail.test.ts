import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as S from "@/products/launch/sales";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/** The owner's setup tabs (2.13–2.22): ledger, signal detail, data quality, domain check, reports, queues, coverage. */
const meta = { ip: "203.0.113.7", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ok = <T>(r: S.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
let t: string, t2: string, owner: Actor, owner2: Actor, rep: Actor, co: string, leadId: string;

beforeAll(async () => {
  t = await makeTenant(); t2 = await makeTenant();
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  owner2 = { userId: await makeUser(t2, "owner"), tenantId: t2, role: "owner" };
  rep = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  co = (await db<{ id: string }>(`insert into sales.companies(tenant_id, ref, name, industry, signals) values ($1,$2,'Acme Labs','Software','[{"kind":"hiring","text":"Hiring 3 AI engineers","when":"2026-12-01"}]'::jsonb) returning id`, [t, "co-" + randomUUID().slice(0, 6)]))[0].id;
  const a = (await db<{ id: string }>("insert into sales.contacts(tenant_id, company_id, ref, name, title, email, verified, revealed_at, phone_state) values ($1,$2,'p1','Ana Ruiz','CTO','ana@acme.test',true,now(),'none') returning id", [t, co]))[0].id;
  await db("insert into sales.contacts(tenant_id, company_id, ref, name, title, email, verified, revealed_at) values ($1,$2,'p2','Ana Ruiz','CTO','ana@acme.test',false,now())", [t, co]);
  leadId = (await db<{ id: string }>("insert into sales.leads(tenant_id, contact_id, company_id, owner_id, stage, value_cents, last_outcome) values ($1,$2,$3,$4,'won',500000,'interested') returning id", [t, a, co, rep.userId]))[0].id;
  await db("insert into sales.activities(tenant_id, lead_id, user_id, kind, outcome, notes, at) values ($1,$2,$3,'call','interested','Wants pricing', now() - interval '1 hour')", [t, leadId, rep.userId]);
});

describe("setup detail (owner only)", () => {
  it("refuses salespeople on the server", async () => {
    await expect(S.outcomeLedger(rep)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(S.salesReports(rep)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(S.setSignalRelevant(rep, meta, { companyId: co, relevant: false })).rejects.toBeInstanceOf(ForbiddenError);
  });
  it("lists counted results in the ledger, and won value against spend", async () => {
    const l = ok(await S.outcomeLedger(owner));
    expect(l.map((x) => x.kind).sort()).toEqual(["Deal won", "Interested buyer"]);
    expect(ok(await S.roi(owner))).toMatchObject({ won30: 500000, units30: 0 });
    expect(ok(await S.outcomeLedger(owner2))).toEqual([]);
  });
  it("shows a signal's detail with the people found, and sets it aside, audited; another business can't open it", async () => {
    const d = ok(await S.signalDetail(owner, co))!;
    expect(d).toMatchObject({ name: "Acme Labs", dismissed: false });
    expect(d.people).toHaveLength(2);
    ok(await S.setSignalRelevant(owner, meta, { companyId: co, relevant: false }));
    expect(ok(await S.signalDetail(owner, co))!.dismissed).toBe(true);
    expect(ok(await S.signalDetail(owner2, co))).toBeNull();
    expect((await db("select 1 from platform.audit_log where tenant_id = $1 and action = 'signal.dismissed'", [t])).length).toBe(1);
  });
  it("finds duplicates and phone gaps; review queues and reports count real records", async () => {
    const q = ok(await S.dataQuality(owner));
    expect(q.contacts).toBe(2);
    expect(q.duplicates.length).toBeGreaterThanOrEqual(1);
    expect(q.phones.none).toBe(1);
    const queues = ok(await S.reviewQueues(owner, { drafts: [] }));
    expect(queues.find((x) => x.key === "unverified")?.count).toBe(1);
    expect(queues.find((x) => x.key === "phones")?.count).toBe(1);
    const r = ok(await S.salesReports(owner));
    expect(r.funnel).toMatchObject({ signals: 1, companies: 1, revealed: 2, leads: 1, won: 1, wonCents: 500000 });
    expect(r.industries[0]).toMatchObject({ industry: "Software", leads: 1, won: 1 });
    expect(JSON.stringify(r)).not.toMatch(/apollo|lusha|telnyx|saleshandy/i);
  });
  it("reads a domain's SPF, DMARC and MX from public DNS, and refuses a non-domain", async () => {
    const fake = async (url: string) => ({ ok: true, json: async () => ({ Answer: url.includes("_dmarc") ? [{ data: "\"v=DMARC1; p=none\"" }] : url.includes("type=MX") ? [{ data: "10 mx.acme.test." }] : [{ data: "\"v=spf1 include:_spf.acme.test ~all\"" }] }) });
    expect(await S.checkDomain("acme.test", fake)).toMatchObject({ spf: "v=spf1 include:_spf.acme.test ~all", dmarc: "v=DMARC1; p=none", mx: ["mx.acme.test"], error: null });
    expect((await S.checkDomain("not a domain", fake)).error).toMatch(/doesn’t look like a domain/);
    expect((await S.checkDomain("acme.test", async () => { throw new Error("x"); })).error).toMatch(/couldn’t read/);
  });
  it("shows coverage risk and relationship memory to whoever manages the team", async () => {
    const c = ok(await S.continuityInsights(owner));
    expect(c.risk.map((r) => r.id)).toEqual(expect.arrayContaining([rep.userId]));
    await expect(S.continuityInsights(rep)).rejects.toBeInstanceOf(ForbiddenError);
  });
  it("relationship memory shows notes people logged, never mailbox reply text", async () => {
    const ct = (await db<{ id: string }>("insert into sales.contacts(tenant_id, company_id, ref, name, title) values ($1,$2,'p3','Bo Chen','CFO') returning id", [t, co]))[0].id;
    const open = (await db<{ id: string }>("insert into sales.leads(tenant_id, contact_id, company_id, owner_id, stage) values ($1,$2,$3,$4,'contacted') returning id", [t, ct, co, rep.userId]))[0].id;
    await db("insert into sales.activities(tenant_id, lead_id, user_id, kind, notes, at) values ($1,$2,$3,'note','Prefers mornings', now() - interval '2 hours')", [t, open, rep.userId]);
    await db("insert into sales.activities(tenant_id, lead_id, user_id, kind, notes, at) values ($1,$2,null,'email','Replied: private reply text', now())", [t, open]);
    const m = ok(await S.continuityInsights(owner)).memory.find((x) => x.leadId === open)!;
    expect(m.lastNote).toBe("Prefers mornings");
  });
});
