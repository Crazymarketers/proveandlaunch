/**
 * Call result codes (finding IND-008, docs/industry/sales/RULES.md): a salesperson records what actually happened on a
 * call (reached, voicemail, no answer, gatekeeper, wrong person, bad number, do not call) as well as the buyer's outcome
 * tag. "Do not call" puts the person on the opt-out lists straight away, a bad number is never dialled again by this
 * business, and an attempt that reached nobody doesn't count as "contacted".
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as S from "@/products/launch/sales";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform } from "@/shared/db/tenant";
import { isOptedOut } from "@/platform/privacy/optouts";
import { PLATFORM_ACTOR, makeTenant, makeUser, seedPriceBook } from "../../../../tests/helpers/fixtures";

const meta = { ip: "203.0.113.7", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ok = <T>(r: S.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };

let t: string, rep: Actor, rep2: Actor, people: string[];

/** A fresh lead with a revealed phone and email, so the call results have something to block. */
async function lead(i: number, phone: string): Promise<string> {
  const leadId = ok(await S.createLead(rep, meta, { contactId: people[i] })).leadId;
  await db("update sales.contacts set phone = $2, email = $3 where id = $1", [people[i], phone, `person${i}.${randomUUID().slice(0, 6)}@calls.example`]);
  return leadId;
}

beforeAll(async () => {
  await seedPriceBook();
  t = await makeTenant(`Call Results ${randomUUID().slice(0, 4)}`);
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, 100, 'seed', 'opening')", [t]);
  await db("insert into billing.accounts(tenant_id) values ($1)", [t]);
  rep = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  rep2 = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  const cos = ok(await S.searchCompanies(rep, { industry: "Dental clinics" }));
  people = [];
  for (const c of cos) { people.push(...ok(await S.companyDetail(rep, c.id))!.people.map((p) => p.id)); if (people.length >= 5) break; }
});

describe("call result codes", () => {
  it("lists the results a salesperson can pick, in plain words", () => {
    expect(S.CALL_RESULTS).toEqual(["reached", "voicemail", "no_answer", "gatekeeper", "wrong_person", "bad_number", "do_not_call"]);
    expect(S.CALL_RESULT_LABEL.do_not_call).toBe("Asked not to be called");
  });

  it("stores the result with the call and shows it on the timeline", async () => {
    const id = await lead(0, "+15125550101");
    ok(await S.logActivity(rep, meta, { leadId: id, kind: "call", callResult: "reached", outcome: "not_now", notes: "Call back in March" }));
    const d = ok(await S.leadDetail(rep, id))!;
    expect(d.activity[0]).toMatchObject({ kind: "call", callResult: "reached", outcome: "not_now" });
    expect(d.lead.stage).toBe("contacted");
  });

  it("doesn't count a voicemail or no answer as contacted", async () => {
    const id = await lead(1, "+15125550102");
    ok(await S.logActivity(rep, meta, { leadId: id, kind: "call", callResult: "voicemail", notes: "Left a message" }));
    expect(ok(await S.leadDetail(rep, id))!.lead.stage).toBe("new");
    ok(await S.logActivity(rep, meta, { leadId: id, kind: "call", callResult: "no_answer", notes: "" }));
    expect(ok(await S.leadDetail(rep, id))!.lead.stage).toBe("new");
  });

  it("refuses a result on anything but a call, and results that aren't on the list", async () => {
    const id = await lead(2, "+15125550103");
    expect(await S.logActivity(rep, meta, { leadId: id, kind: "note", callResult: "voicemail", notes: "x" })).toEqual({ ok: false, error: "Only calls have a call result.", field: "callResult" });
    expect((await S.logActivity(rep, meta, { leadId: id, kind: "call", callResult: "hung_up" as never, notes: "" })).ok).toBe(false);
    expect((await db<{ n: number }>("select count(*)::int n from sales.activities where lead_id = $1", [id]))[0].n).toBe(0);
  });

  it("puts a 'do not call' on the shared opt-out list and the business's list, closes the lead and audits it", async () => {
    const id = await lead(3, "+15125550104");
    const r = await S.logActivity(rep, meta, { leadId: id, kind: "call", callResult: "do_not_call", notes: "Asked us to stop calling" });
    expect(r).toMatchObject({ ok: true, message: expect.stringContaining("won’t be contacted again") });
    const d = ok(await S.leadDetail(rep, id))!;
    expect(d.optedOut).toBe(true);
    expect(d.lead).toMatchObject({ stage: "lost" });
    expect(await withPlatform(PLATFORM_ACTOR, (q) => isOptedOut(q, { phone: "+15125550104" }))).toBe(true);
    expect((await db("select * from sales.suppressions where tenant_id = $1 and value = '+15125550104'", [t])).length).toBe(1);
    expect((await db("select * from platform.audit_log where tenant_id = $1 and action = 'lead.opted_out' and target_id = $2", [t, id])).length).toBe(1);
  });

  it("never dials a bad number again for this business, and audits it", async () => {
    const id = await lead(4, "+15125550105");
    ok(await S.logActivity(rep, meta, { leadId: id, kind: "call", callResult: "bad_number", notes: "Disconnected" }));
    const s = await db<{ reason: string }>("select reason from sales.suppressions where tenant_id = $1 and value = '+15125550105'", [t]);
    expect(s).toEqual([{ reason: "Bad number" }]);
    expect((await db("select * from platform.audit_log where tenant_id = $1 and action = 'lead.bad_number' and target_id = $2", [t, id])).length).toBe(1);
    // A bad number is this business's list only: it isn't a person asking to be left alone.
    expect(await withPlatform(PLATFORM_ACTOR, (q) => isOptedOut(q, { phone: "+15125550105" }))).toBe(false);
  });

  it("publishes the result so the learning loop counts only real conversations", async () => {
    const e = await db<{ payload: Record<string, unknown> }>("select payload from platform.events_outbox where tenant_id = $1 and type = 'call.logged' order by id", [t]);
    expect(e.map((x) => x.payload.result)).toEqual(["reached", "voicemail", "no_answer", "do_not_call", "bad_number"]);
  });

  it("keeps another salesperson off someone else's lead", async () => {
    const [{ id }] = await db<{ id: string }>("select id from sales.leads where tenant_id = $1 limit 1", [t]);
    expect(await S.logActivity(rep2, meta, { leadId: id, kind: "call", callResult: "do_not_call", notes: "" })).toEqual({ ok: false, error: "That lead no longer exists." });
  });
});
