import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as I from "@/platform/integrations";
import { DEFAULT_LIMITS, listAdapters, registerAdapter, unregisterAdapter } from "@/platform/integrations/catalog";
import { ProviderError } from "@/platform/integrations/errors";
import { mockData } from "@/platform/integrations/adapters/mock-data";
import { mockOutreach } from "@/platform/integrations/adapters/mock-outreach";
import { recordOptOut } from "@/platform/privacy";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../tests/helpers/fixtures";
import { signed } from "../../../tests/helpers/webhook";

/** The only door other modules use: every contract, on mocks with no keys, never naming a provider. */
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
let t: string, live: string, rep: string, liveRep: string, admin: string;
const as = <T>(fn: Parameters<typeof withTenant<T>>[1], tenant = t, user = rep) => withTenant({ tenantId: tenant, userId: user, role: "sales" }, fn);
const prospect = () => ({ email: `sam.${randomUUID().slice(0, 6)}@client.example`, firstName: "Sam", lastName: "Reyes", company: "Client Co" });
const range = { from: "2026-12-07T09:00:00Z", to: "2026-12-08T17:00:00Z", durationMin: 30 };
const SECRET = "whsec_facade_" + "f".repeat(24);

beforeAll(async () => {
  registerAdapter({ key: "FacadeSeq", version: "1.0.0", flag: null, ownership: "platform", ports: { outreach: () => mockOutreach }, limits: DEFAULT_LIMITS, creditCents: 3 });
  await db("insert into integrations.providers(key, display_name, category) values ('FacadeSeq','FacadeSeq','contacts') on conflict do nothing");
  t = await makeTenant(); live = await makeTenant();
  rep = await makeUser(t, "sales"); liveRep = await makeUser(live, "sales");
  admin = await makeUser(null, "super_admin");
  await db("insert into integrations.routing(tenant_id, choices) values ($1, $2)", [live, { out: "FacadeSeq" }]);
  await withPlatform({ userId: admin }, (q) => I.setWebhookSecret(q, { userId: admin, tenantId: null, role: "super_admin" }, "mock", SECRET));
});
afterAll(() => unregisterAdapter("FacadeSeq"));

describe("integrations facade", () => {
  it("runs every contract on the demo adapters with no keys set", async () => {
    const leadId = randomUUID();
    await as(async (q) => {
      expect((await I.data.findCompanies(q, { industry: "Dental clinics" })).length).toBeGreaterThan(0);
      expect((await I.data.findContacts(q, "mk-c1")).length).toBeGreaterThan(0);
      expect(await I.data.enrichContact(q, "mk-p1", { credits: 1 })).toMatchObject({ verified: true });
      expect(await I.data.enrichCompany(q, "mk-c1")).toMatchObject({ name: "Bright Smile Dental" });
      expect((await I.data.getSignals(q, "mk-c1")).length).toBeGreaterThan(0);
      await I.outreach.upsertProspect(q, { leadId, prospect: prospect() });
      await I.outreach.addToSequence(q, { leadId, sequenceId: "seq-1" });
      expect((await I.outreach.getActivity(q, { leadId, since: "2000-01-01T00:00:00Z" })).length).toBe(1);
      await I.outreach.pauseProspect(q, { leadId });
      const { callId } = await I.calling.startCall(q, { leadId, to: "+15125550111", from: "+15125550100", record: true });
      await I.calling.endCall(q, { callId });
      expect(await I.calling.getRecording(q, { callId })).toMatchObject({ url: expect.stringContaining(".example/") });
      expect(await I.calling.getTranscript(q, { callId })).toMatchObject({ text: expect.stringContaining("may be recorded") });
      expect(await I.calling.sendText(q, { to: "+15125550111", from: "+15125550100", body: "Hi" })).toMatchObject({ messageId: expect.any(String) });
      expect((await I.calendar.listAvailability(q, range)).length).toBeGreaterThan(0);
      const { eventId } = await I.calendar.createEvent(q, { title: "Intro call", start: "2026-12-07T10:00:00Z", end: "2026-12-07T10:30:00Z", attendees: [] });
      await I.calendar.updateEvent(q, eventId, { title: "Intro call (moved)" });
    });
  });

  it("refuses to push, call or text a person who opted out", async () => {
    const p = prospect();
    await as((q) => recordOptOut(q, { email: p.email, phone: "+15125550177" }));
    await expect(as((q) => I.outreach.upsertProspect(q, { leadId: randomUUID(), prospect: p }))).rejects.toBeInstanceOf(I.OptedOut);
    await expect(as((q) => I.calling.startCall(q, { leadId: randomUUID(), to: "+1 512 555 0177", from: "+15125550100", record: false }))).rejects.toBeInstanceOf(I.OptedOut);
    await expect(as((q) => I.calling.sendText(q, { to: "+15125550177", from: "+15125550100", body: "Hi" }))).rejects.toBeInstanceOf(I.OptedOut);
  });

  it("won't enrol someone in a sequence after they opt out", async () => {
    const leadId = randomUUID(), p = prospect();
    await as((q) => I.outreach.upsertProspect(q, { leadId, prospect: p }));
    await as((q) => recordOptOut(q, { email: p.email }));
    await expect(as((q) => I.outreach.addToSequence(q, { leadId, sequenceId: "seq-1" }))).rejects.toBeInstanceOf(I.OptedOut);
  });

  it("says how old a stored company record is when it's served because providers are down", async () => {
    registerAdapter({ key: "DownData", version: "1.0.0", flag: null, ownership: "platform", limits: { ...DEFAULT_LIMITS, maxAttempts: 1 }, creditCents: 0,
      ports: { data: () => ({ ...mockData, enrichCompany: async () => { throw new ProviderError("server", "down"); } }) } });
    try {
      const down = await makeTenant(), u = await makeUser(down, "sales");
      await db("insert into integrations.providers(key, display_name, category) values ('DownData','DownData','contacts') on conflict do nothing");
      await db("insert into integrations.routing(tenant_id, choices) values ($1, $2)", [down, { con: "DownData" }]);
      const old = new Date(Date.now() - 400 * 86400000);
      await db(`insert into integrations.records(tenant_id, kind, source, external_id, data, retrieved_at, last_verified_at) values ($1,'company','demo','dc-old',$2,$3,$3)`,
        [down, { ref: "dc-old", name: "Old Co", industry: "Dental clinics", city: "Austin, TX", staff: 10, sizeBand: "1-10", website: null, founded: null, revenueBand: null, locations: 1, signals: [], peopleFound: 0 }, old]);
      const r = await as((q) => I.data.enrichCompany(q, "dc-old"), down, u);
      expect(r).toMatchObject({ name: "Old Co", retrievedAt: old.toISOString(), lastVerifiedAt: old.toISOString() });
    } finally { unregisterAdapter("DownData"); }
  });

  it("links pushed prospects so a later webhook finds the lead", async () => {
    const leadId = randomUUID(), p = prospect();
    await as((q) => I.outreach.upsertProspect(q, { leadId, prospect: p }));
    const [ref] = await db<{ external_id: string; provider_key: string }>("select external_id, provider_key from integrations.external_refs where our_id = $1", [leadId]);
    expect(ref.provider_key).toBe("mock");
    const s = signed({ events: [{ id: "evt-" + randomUUID(), type: "email.replied", externalId: ref.external_id, at: new Date().toISOString(), threadId: "th-f" }] }, SECRET);
    expect(await I.receiveWebhook({ providerKey: "mock", raw: s.raw, headers: s.headers })).toEqual({ status: 200, outcome: "published" });
    expect((await db<{ payload: unknown }>("select payload from platform.events_outbox where type = 'email.replied' and tenant_id = $1 order by id desc limit 1", [t]))[0].payload)
      .toEqual({ leadId, threadId: "th-f" });
  });

  it("logs every live call with business, user, provider, result and time", async () => {
    const leadId = randomUUID();
    await as((q) => I.outreach.upsertProspect(q, { leadId, prospect: prospect() }), live, liveRep);
    const [row] = await db<{ tenant_id: string; user_id: string; operation: string; result: string; at: Date; key: string }>(`select c.tenant_id, c.user_id, c.operation, c.result, c.at, p.key
      from integrations.provider_calls c join integrations.providers p on p.id = c.provider_id where c.tenant_id = $1 order by c.id desc limit 1`, [live]);
    expect(row).toMatchObject({ tenant_id: live, user_id: liveRep, operation: "upsertProspect", result: "ok", key: "FacadeSeq" });
    expect(row.at).toBeInstanceOf(Date);
    const [job] = await db<{ payload: Record<string, unknown> }>("select payload from integrations.jobs where tenant_id = $1 order by id desc limit 1", [live]);
    expect(JSON.stringify(job.payload)).not.toContain("@");
  });

  it("never puts a provider name in anything it returns", async () => {
    const leadId = randomUUID();
    const out = await as(async (q) => [
      await I.data.findCompanies(q, { industry: "Software" }), await I.data.enrichCompany(q, "mk-c14"),
      await I.outreach.upsertProspect(q, { leadId, prospect: prospect() }), await I.calendar.listAvailability(q, range),
    ], live, liveRep);
    const names = listAdapters().map((d) => d.key).filter((k) => k !== "mock");
    const json = JSON.stringify(out);
    for (const n of names) expect(json).not.toContain(n);
  });
});
