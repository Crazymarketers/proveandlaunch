import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as S from "@/products/launch/sales";
import { outreach } from "@/platform/integrations";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/** Follow-up sequences (3.14, 3.15) on the demo sequencer: the library, the step editor and who may change what. */
const meta = { ip: "203.0.113.7", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ok = <T>(r: S.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };

let t: string, t2: string, owner: Actor, owner2: Actor, rep: Actor, rep2: Actor, mkt: Actor;

async function lead(ownerId: string, name: string) {
  const tag = randomUUID().slice(0, 8);
  const co = (await db<{ id: string }>("insert into sales.companies(tenant_id, ref, name, industry) values ($1,$2,'Acme','Software') returning id", [t, "co-" + tag]))[0].id;
  const ct = (await db<{ id: string }>("insert into sales.contacts(tenant_id, company_id, ref, name, title, email, verified) values ($1,$2,$3,$4,'Ops lead',$5,true) returning id", [t, co, "p-" + tag, name, `${tag}@acme-prospect.com`]))[0].id;
  return (await db<{ id: string }>("insert into sales.leads(tenant_id, contact_id, company_id, owner_id) values ($1,$2,$3,$4) returning id", [t, ct, co, ownerId]))[0].id;
}
const enrol = (leadId: string, seq: string, status: string, by: string) =>
  db(`insert into integrations.outreach_enrolments(tenant_id, lead_id, provider_key, external_id, sequence_id, sequence_name, subject_hash, status, created_by)
      values ($1,$2,'mock',$3,$4,'Intro',$5,$6,$7)`, [t, leadId, "mo-" + randomUUID().slice(0, 8), seq, "a".repeat(64), status, by]);

beforeAll(async () => {
  t = await makeTenant(); t2 = await makeTenant();
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  owner2 = { userId: await makeUser(t2, "owner"), tenantId: t2, role: "owner" };
  rep = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  rep2 = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  mkt = { userId: await makeUser(t, "marketing_lead"), tenantId: t, role: "marketing_lead" };
});

describe("checkSteps", () => {
  const e = (message: string, channel: "email" | "call" | "text" = "email", day = 0) => ({ day, channel, message });
  it("accepts steps in order with known merge fields", () => {
    expect(outreach.checkSteps([e("Hi [first name] at [company]"), e("Call them", "call", 2), e("Hi, it’s [rep name]. Reply STOP to opt out.", "text", 3)])).toBeNull();
  });
  it("explains what's wrong", () => {
    expect(outreach.checkSteps([])).toMatch(/at least one/);
    expect(outreach.checkSteps([e("a", "email", 3), e("b", "email", 1)])).toMatch(/Put the steps in order/);
    expect(outreach.checkSteps([e("  ")])).toMatch(/needs a message/);
    expect(outreach.checkSteps([e("Hi [nickname]")])).toMatch(/isn’t a merge field/);
    expect(outreach.checkSteps([e("x", "email", 91)])).toMatch(/0 to 90/);
    expect(outreach.checkSteps([e("Hello there", "text")])).toMatch(/Reply STOP/);
    expect(outreach.checkSteps(Array.from({ length: 13 }, () => e("x")))).toMatch(/at most 12/);
  });
});

describe("Sequence library and editor", () => {
  it("refuses people outside sales, and lets only the owner change sequences", async () => {
    await expect(S.sequenceLibrary(mkt)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(S.saveSequence(rep, meta, { sequenceId: "demo-intro", steps: [] })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(S.newSequence(rep, meta, { name: "Mine" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(S.setSequenceActive(rep, meta, { sequenceId: "demo-intro", active: false })).rejects.toBeInstanceOf(ForbiddenError);
    // The database refuses a salesperson's write too.
    await expect(withTenant({ tenantId: t, userId: rep.userId, role: "sales" }, (q) => q.query(
      "insert into integrations.demo_sequences(tenant_id, sequence_id, name, updated_by) values ($1,'demo-x','x',$2)", [t, rep.userId]))).rejects.toThrow(/row-level security/);
  });

  it("lists the demo sequences with steps and numbers; a salesperson's cover only their leads", async () => {
    const a = await lead(rep.userId, "Ana Ruiz"), b = await lead(rep.userId, "Ben Cole"), c = await lead(rep2.userId, "Cara Diaz");
    await enrol(a, "demo-intro", "replied", rep.userId); await enrol(b, "demo-intro", "active", rep.userId); await enrol(c, "demo-intro", "unsubscribed", rep2.userId);
    await db("insert into sales.meetings(tenant_id, lead_id, owner_id, title, starts_at, ends_at, time_zone, status, response, demo) values ($1,$2,$3,'Intro',now()+interval '1 day',now()+interval '25 hours','UTC','scheduled','accepted',true)", [t, a, rep.userId]);
    const lib = ok(await S.sequenceLibrary(owner));
    expect(lib.editing).toBe("demo");
    expect(lib.canEdit).toBe(true);
    const intro = lib.rows.find((r) => r.id === "demo-intro")!;
    expect(intro).toMatchObject({ steps: 3, channels: "Email", enrolled: 3, sending: 1, replyRate: 33, meetingRate: 33, optOutRate: 33 });
    expect(lib.enrolments.map((e) => e.lead).sort()).toEqual(["Ana Ruiz", "Ben Cole", "Cara Diaz"]);
    const mine = ok(await S.sequenceLibrary(rep));
    expect(mine.canEdit).toBe(false);
    expect(mine.enrolments.map((e) => e.lead).sort()).toEqual(["Ana Ruiz", "Ben Cole"]);
    expect(mine.rows.find((r) => r.id === "demo-intro")).toMatchObject({ enrolled: 2, replyRate: 50, optOutRate: 0 });
  });

  it("saves steps for this business only, audited, and refuses bad steps", async () => {
    const steps = [{ day: 0, channel: "email", message: "Hi [first name]" }, { day: 2, channel: "call", message: "Call" }];
    expect((await S.saveSequence(owner, meta, { sequenceId: "demo-intro", name: "AI hiring", steps: [{ day: 0, channel: "text", message: "Hi" }] }))).toMatchObject({ ok: false, error: expect.stringMatching(/Reply STOP/) });
    ok(await S.saveSequence(owner, meta, { sequenceId: "demo-intro", name: "AI hiring", steps }));
    const ed = ok(await S.sequenceEditor(owner, "demo-intro"))!;
    expect(ed).toMatchObject({ name: "AI hiring", steps, canEdit: true });
    expect(ok(await S.sequenceEditor(rep, "demo-intro"))).toMatchObject({ name: "AI hiring", canEdit: false });
    // Another business still has the sample steps.
    expect(ok(await S.sequenceEditor(owner2, "demo-intro"))).toMatchObject({ name: "Intro · 3 emails over 10 days", stats: { steps: 3 } });
    const a = await db<{ action: string }>("select action from platform.audit_log where tenant_id = $1 and action = 'sequence.steps_saved'", [t]);
    expect(a).toHaveLength(1);
    expect(ok(await S.sequenceEditor(owner, "demo-nope"))).toBeNull();
  });

  it("starts a new paused sequence and turns it on; it can then take leads", async () => {
    const { id } = ok(await S.newSequence(owner, meta, { name: "Webinar follow-up" }));
    expect(id).toMatch(/^demo-/);
    let lib = ok(await S.sequenceLibrary(owner));
    expect(lib.rows.find((r) => r.id === id)).toMatchObject({ name: "Webinar follow-up", active: false, steps: 1 });
    expect(ok(await S.sequenceLibrary(owner2)).rows.some((r) => r.id === id)).toBe(false);
    ok(await S.setSequenceActive(owner, meta, { sequenceId: id, active: true }));
    lib = ok(await S.sequenceLibrary(owner));
    expect(lib.rows.find((r) => r.id === id)?.active).toBe(true);
    const ready = await withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => outreach.readiness(q, id));
    expect(ready.unsubscribeLink).toBe(true);
    const acts = await db<{ action: string }>("select action from platform.audit_log where tenant_id = $1 and target_id = $2 order by at", [t, id]);
    expect(acts.map((x) => x.action)).toEqual(["sequence.created", "sequence.turned_on"]);
  });
});
