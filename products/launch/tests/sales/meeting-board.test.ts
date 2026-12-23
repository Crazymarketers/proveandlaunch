import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as S from "@/products/launch/sales";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/** The Meetings workspace (3.12, 3.13): the board, outcomes and reminders, each person limited to their own meetings. */
const meta = { ip: "203.0.113.7", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ok = <T>(r: S.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const H = 3_600_000;

let t: string, owner: Actor, rep: Actor, rep2: Actor, mkt: Actor, outsider: Actor;

async function lead(ownerId: string, name: string) {
  const tag = randomUUID().slice(0, 8);
  const co = (await db<{ id: string }>("insert into sales.companies(tenant_id, ref, name, industry) values ($1,$2,'Acme','Software') returning id", [t, "co-" + tag]))[0].id;
  const ct = (await db<{ id: string }>("insert into sales.contacts(tenant_id, company_id, ref, name, title, email, verified) values ($1,$2,$3,$4,'Ops lead',$5,true) returning id", [t, co, "p-" + tag, name, `${tag}@acme-prospect.com`]))[0].id;
  return (await db<{ id: string }>("insert into sales.leads(tenant_id, contact_id, company_id, owner_id) values ($1,$2,$3,$4) returning id", [t, ct, co, ownerId]))[0].id;
}
const meeting = async (leadId: string, ownerId: string, startsIn: number, response = "accepted") =>
  (await db<{ id: string }>(`insert into sales.meetings(tenant_id, lead_id, owner_id, title, starts_at, ends_at, time_zone, status, response, demo)
    values ($1,$2,$3,'Discovery call',$4,$5,'America/Chicago','scheduled',$6,true) returning id`, [t, leadId, ownerId, new Date(Date.now() + startsIn), new Date(Date.now() + startsIn + H / 2), response]))[0].id;

beforeAll(async () => {
  t = await makeTenant();
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  rep = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  rep2 = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  mkt = { userId: await makeUser(t, "marketing_lead"), tenantId: t, role: "marketing_lead" };
  outsider = { userId: await makeUser(await makeTenant(), "sales"), tenantId: undefined as never, role: "sales" };
  outsider.tenantId = (await db<{ tenant_id: string }>("select tenant_id from identity.users where id = $1", [outsider.userId]))[0].tenant_id;
  ok(await S.saveSetup(owner, meta, { section: "email", data: { footer: "Acme LLC · 1 Main St\nReply stop to opt out." } }));
});

describe("Meetings", () => {
  it("refuses people outside sales, on the server", async () => {
    await expect(S.meetingBoard(mkt)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(S.logMeetingOutcome(mkt, meta, { meetingId: randomUUID(), outcome: "went_well" })).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("splits upcoming, needs action and outcomes, a salesperson seeing only their own", async () => {
    const soon = await meeting(await lead(rep.userId, "Tomás Ortega"), rep.userId, 4 * H, "needs_action");
    const past = await meeting(await lead(rep.userId, "Hannah Lee"), rep.userId, -3 * H);
    const theirs = await meeting(await lead(rep2.userId, "Marcus Bell"), rep2.userId, 24 * H);
    const b = ok(await S.meetingBoard(rep));
    expect(b.upcoming.map((m) => m.id)).toEqual([soon]);
    expect(b.needs.map((m) => [m.id, m.needs])).toEqual(expect.arrayContaining([[soon, "Not accepted yet: send a reminder"], [past, "Log how it went"]]));
    expect(JSON.stringify(b)).not.toContain(theirs);
    expect(ok(await S.meetingBoard(owner)).upcoming.map((m) => m.id)).toEqual(expect.arrayContaining([soon, theirs]));
    expect(ok(await S.meetingBoard(outsider)).upcoming).toEqual([]);
    expect(ok(await S.meetingDetail(rep, theirs))).toBeNull();
  });

  it("logs an outcome once the meeting started, on the timeline and audited; counts the show rate", async () => {
    const l = await lead(rep.userId, "Ruth Adeyemi");
    const done = await meeting(l, rep.userId, -2 * H);
    const later = await meeting(l, rep.userId, 5 * H);
    expect(await S.logMeetingOutcome(rep, meta, { meetingId: later, outcome: "went_well" })).toMatchObject({ ok: false, error: "You can log how it went once the meeting has started." });
    ok(await S.logMeetingOutcome(rep, meta, { meetingId: done, outcome: "no_show", notes: "Didn't join" }));
    expect((await db<{ outcome: string }>("select outcome from sales.meetings where id = $1", [done]))[0].outcome).toBe("no_show");
    expect((await db<{ next_step: string }>("select next_step from sales.leads where id = $1", [l]))[0].next_step).toBe("Recover the no-show: propose new times");
    expect(await db("select 1 from platform.audit_log where action = 'meeting.outcome_logged' and target_id = $1", [l])).toHaveLength(1);
    const b = ok(await S.meetingBoard(rep));
    expect(b.outcomes.map((m) => m.id)).toContain(done);
    expect(b.stats.noShows).toBeGreaterThanOrEqual(1);
    expect(await S.logMeetingOutcome(rep2, meta, { meetingId: done, outcome: "went_well" })).toMatchObject({ ok: false, error: "That meeting no longer exists." });
  });

  it("sends a reminder from the person's own mailbox once a day, only before the meeting", async () => {
    const m = await meeting(await lead(rep.userId, "Ken Watanabe"), rep.userId, 20 * H);
    expect(await S.sendMeetingReminder(rep, meta, { meetingId: m })).toMatchObject({ ok: true, data: { demo: true } });
    expect(await S.sendMeetingReminder(rep, meta, { meetingId: m })).toEqual({ ok: false, error: "A reminder already went out today." });
    const past = await meeting(await lead(rep.userId, "Ivy Okafor"), rep.userId, -H);
    expect(await S.sendMeetingReminder(rep, meta, { meetingId: past })).toEqual({ ok: false, error: "That meeting has already started." });
    expect(await S.sendMeetingReminder(rep2, meta, { meetingId: m })).toEqual({ ok: false, error: "That meeting no longer exists." });
  });
});
