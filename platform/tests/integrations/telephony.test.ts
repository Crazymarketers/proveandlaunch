import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { randomUUID, generateKeyPairSync, sign } from "node:crypto";
import * as S from "@/products/launch/sales";
import * as AI from "@/platform/ai";
import * as I from "@/platform/integrations";
import { chargeDueNumbers } from "@/platform/integrations/numbers";
import { checkRegistrations } from "@/platform/integrations/texting";
import { encodeState } from "@/platform/integrations/adapters/telnyx";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { dispatchEvents } from "@/shared/events/consume";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser, seedPriceBook } from "../../../tests/helpers/fixtures";

/**
 * Calling and texting end to end with the demo voice provider (TELNYX_ADAPTER off): numbers billed in credits, a
 * click-to-call that plays the disclosure before recording, encrypted recordings and transcripts, the AI call summary
 * the rep confirms, Do Not Call, calling hours, the texting registration gate, STOP, and tenant isolation.
 * The clock is pinned to 2026-12-03 19:00 UTC (1pm in Austin) so calling hours are predictable.
 */
const meta = { ip: "203.0.113.9", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const credits = async (t: string) => (await db<{ b: number }>("select coalesce(sum(delta),0)::int b from billing.credit_ledger where tenant_id = $1", [t]))[0].b;
const audits = async (t: string | null, action: string) => db("select * from platform.audit_log where ($1::uuid is null or tenant_id = $1) and action = $2", [t, action]);
const ok = <T>(r: S.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const as = <T>(a: Actor, fn: (q: Parameters<Parameters<typeof withTenant>[1]>[0]) => Promise<T>) =>
  withTenant({ tenantId: a.tenantId!, userId: a.userId, role: a.role as "owner" }, fn);
const platform = <T>(a: Actor, fn: (q: Parameters<Parameters<typeof withPlatform>[1]>[0]) => Promise<T>) => withPlatform({ userId: a.userId }, fn);

let t: string, other: string, owner: Actor, rep: Actor, rep2: Actor, outsider: Actor, staff: Actor;
let lead: string, dncLead: string, numberId: string;

async function business(label: string, opening: number) {
  const id = await makeTenant(`${label} ${randomUUID().slice(0, 4)}`);
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, $2, 'seed', 'opening')", [id, opening]);
  await db("insert into billing.accounts(tenant_id) values ($1)", [id]);
  return id;
}
async function makeLead(tenantId: string, ownerId: string, name: string, phone: string | null) {
  const tag = randomUUID().slice(0, 8);
  const co = (await db<{ id: string }>("insert into sales.companies(tenant_id, ref, name, industry) values ($1, $2, 'Bright Smile Dental', 'Dental clinics') returning id", [tenantId, "c-" + tag]))[0].id;
  const ct = (await db<{ id: string }>(`insert into sales.contacts(tenant_id, company_id, ref, name, title, phone, revealed_at) values ($1, $2, $3, $4, 'Office manager', $5, now()) returning id`,
    [tenantId, co, "p-" + tag, name, phone]))[0].id;
  return (await db<{ id: string }>("insert into sales.leads(tenant_id, contact_id, company_id, owner_id) values ($1, $2, $3, $4) returning id", [tenantId, ct, co, ownerId]))[0].id;
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-03T19:00:00Z"));
  await seedPriceBook();
  await db("insert into integrations.providers(key, display_name, category) values ('Telnyx','Telnyx','voice') on conflict do nothing");
  t = await business("Sunrise Calls", 200);
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  rep = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  rep2 = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  other = await business("Elsewhere Calls", 200);
  outsider = { userId: await makeUser(other, "sales"), tenantId: other, role: "sales" };
  staff = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  lead = await makeLead(t, rep.userId, "Maria Lopez", "(512) 555-0181");
  dncLead = await makeLead(t, rep.userId, "Paul Nguyen", "737-555-0123");
});
afterAll(() => { vi.useRealTimers(); });

describe("business numbers, billed in credits", () => {
  it("lets only the owner search and buy; the first month is charged and audited", async () => {
    await expect(as(rep, (q) => I.calling.searchNumbers(q, rep, { areaCode: "512" }))).rejects.toBeInstanceOf(ForbiddenError);
    const choices = await as(owner, (q) => I.calling.searchNumbers(q, owner, { areaCode: "512" }));
    expect(choices.length).toBeGreaterThan(0);
    expect(choices[0]).toMatchObject({ credits: 30, texting: true });
    expect(JSON.stringify(choices)).not.toMatch(/telnyx|mock/i);
    await expect(as(owner, (q) => I.calling.buyNumber(q, owner, { e164: choices[0].e164, credits: 5 }))).rejects.toThrow(/monthly price is now 30 credits/);
    const before = await credits(t);
    const n = await as(owner, (q) => I.calling.buyNumber(q, owner, { e164: choices[0].e164, credits: 30 }));
    numberId = n.id;
    expect(n).toMatchObject({ e164: choices[0].e164, status: "active", texting: "unregistered", monthlyCredits: 30 });
    expect(await credits(t)).toBe(before - 30);
    expect(await audits(t, "phone_number.bought")).toHaveLength(1);
  });

  it("charges each number monthly and pauses it when the business runs out of credits", async () => {
    const poor = await business("Poor Calls", 35);
    const o = { userId: await makeUser(poor, "owner"), tenantId: poor, role: "owner" } as Actor;
    const [c] = await as(o, (q) => I.calling.searchNumbers(q, o, { areaCode: "214" }));
    const n = await as(o, (q) => I.calling.buyNumber(q, o, { e164: c.e164, credits: 30 }));
    expect(await credits(poor)).toBe(5);
    await db("update integrations.phone_numbers set next_charge_at = now() - interval '1 minute' where id = $1", [n.id]);
    const r = await chargeDueNumbers();
    expect(r.suspended).toBeGreaterThanOrEqual(1);
    expect((await db<{ status: string }>("select status from integrations.phone_numbers where id = $1", [n.id]))[0].status).toBe("suspended");
    expect(await credits(poor)).toBe(5);
    await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, 100, 'top up', 'purchase')", [poor]);
    await chargeDueNumbers(); // not due again yet: retried hourly
    expect(await credits(poor)).toBe(105);
    await db("update integrations.phone_numbers set next_charge_at = now() - interval '1 minute' where id = $1", [n.id]);
    await chargeDueNumbers();
    expect((await db<{ status: string }>("select status from integrations.phone_numbers where id = $1", [n.id]))[0].status).toBe("active");
    expect(await credits(poor)).toBe(75);
  });
});

describe("click-to-call", () => {
  it("shows the rep why they can or can't call, without naming the service", async () => {
    const p = ok(await S.callPanel(rep, lead))!;
    expect(p).toMatchObject({ canCall: true, blocked: null, recordCalls: true, phoneMasked: "••• 0181", consentMessage: I.CONSENT_MESSAGE });
    expect(p.textBlocked).toMatch(/carrier registration/);
    expect(JSON.stringify(p)).not.toMatch(/telnyx/i);
    expect(ok(await S.callPanel(outsider, lead))).toBeNull();
  });

  it("plays the disclosure before recording, stores the recording and transcript encrypted, and puts the call on the lead", async () => {
    const before = await credits(t);
    const started = ok(await S.startCall(rep, meta, { leadId: lead }));
    expect(started).toMatchObject({ demo: true });
    const call = (await db<{ status: string; consent_source: string | null; consent_at: Date | null; recording_started_at: Date | null; peer_masked: string }>(
      "select * from integrations.calls where id = $1", [started.callId]))[0];
    expect(call.status).toBe("answered");
    expect(call.consent_source).toBe("played");
    expect(call.peer_masked).not.toContain("0181".padStart(10, "5"));
    expect(ok(await S.callStatus(rep2, started.callId))).toBeNull();
    expect(ok(await S.callStatus(outsider, started.callId))).toBeNull();
    expect(ok(await S.callStatus(rep, started.callId))).toMatchObject({ status: "answered", consent: true, recorded: true });

    vi.setSystemTime(new Date("2026-12-03T19:02:05Z"));
    ok(await S.hangUp(rep, meta, { callId: started.callId }));
    const done = ok(await S.callStatus(rep, started.callId))!;
    expect(done).toMatchObject({ status: "completed", recording: "stored", transcript: true });
    expect(await credits(t)).toBe(before); // demo calls cost nothing

    const stored = (await db<{ ciphertext: Buffer }>("select ciphertext from integrations.call_recordings where call_id = $1", [started.callId]))[0];
    const played = ok(await S.callRecording(rep, meta, started.callId))!;
    expect(played.contentType).toBe("audio/mpeg");
    expect(Buffer.compare(stored.ciphertext, played.bytes)).not.toBe(0);
    expect(stored.ciphertext.includes(played.bytes.subarray(0, 16))).toBe(false);
    expect(ok(await S.callRecording(rep2, meta, started.callId))).toBeNull();
    expect(await audits(t, "call.recording_played")).toHaveLength(1);

    const raw = (await db<{ transcript_ct: string }>("select transcript_ct from integrations.calls where id = $1", [started.callId]))[0].transcript_ct;
    const tr = ok(await S.callTranscript(rep, meta, { callId: started.callId }));
    expect(tr.text.length).toBeGreaterThan(10);
    expect(raw).not.toContain(tr.text.slice(0, 12));
    expect(await S.callTranscript(rep2, meta, { callId: started.callId })).toEqual({ ok: false, error: "That call isn’t yours." });

    await dispatchEvents();
    const notes = await db<{ notes: string }>("select notes from sales.activities where lead_id = $1 and kind = 'call'", [lead]);
    expect(notes.map((n) => n.notes)).toContain("Call, 2:05 · Connected");
    expect((await db<{ stage: string }>("select stage from sales.leads where id = $1", [lead]))[0].stage).toBe("contacted");
  });

  it("writes a call summary with a suggested outcome that only the rep's confirmation saves", async () => {
    const pending = await db<{ status: string }>("select status from ai.suggestions where lead_id = $1 and kind = 'call_summary'", [lead]);
    expect(pending.map((p) => p.status)).toEqual(["pending"]);
    const r = await AI.runCallSummaries(5);
    expect(r.written).toBe(1);
    const a = ok(await AI.assistantFor(rep, lead))!;
    expect(a.callSummary).toMatchObject({ status: "draft" });
    expect(ok(await AI.assistantFor(outsider, lead))).toBeNull();
    const s = a.callSummary!;
    expect(await AI.approveCallSummary(rep2, meta, { suggestionId: s.id, summary: "Nope", outcome: null })).toMatchObject({ ok: false });
    ok(await AI.approveCallSummary(rep, meta, { suggestionId: s.id, summary: "Wants pricing for two clinics.", outcome: "interested", nextStep: "Send pricing" }));
    const note = await db<{ notes: string; outcome: string }>("select notes, outcome from sales.activities where lead_id = $1 and kind = 'note' order by id desc limit 1", [lead]);
    expect(note[0]).toMatchObject({ notes: "Call summary: Wants pricing for two clinics.", outcome: "interested" });
    expect(await audits(t, "ai.draft_approved")).toHaveLength(1);
  });

  it("refuses numbers on the Do Not Call list, the suppression list, outside calling hours, or without credits", async () => {
    await expect(platform(rep, (q) => I.calling.importDnc(q, rep, { areaCodes: ["737"], numbers: "7375550123", source: "FTC download test" }))).rejects.toBeInstanceOf(ForbiddenError);
    await platform(staff, (q) => I.calling.importDnc(q, staff, { areaCodes: ["737"], numbers: "7375550123\n7375550124", source: "FTC download test" }));
    expect(await audits(null, "dnc.imported")).not.toHaveLength(0);
    expect(ok(await S.callPanel(rep, dncLead))!.blocked).toMatch(/Do Not Call/);
    expect(await S.startCall(rep, meta, { leadId: dncLead })).toEqual({ ok: false, error: "This number is on the National Do Not Call Registry." });

    vi.setSystemTime(new Date("2026-12-04T03:30:00Z")); // 9:30pm in Austin
    const late = await S.startCall(rep, meta, { leadId: lead });
    expect(late.ok).toBe(false);
    expect(!late.ok && late.error).toMatch(/outside 8am–9pm/);
    vi.setSystemTime(new Date("2026-12-03T19:10:00Z"));

    const broke = await business("Broke Calls", 0);
    const bo = { userId: await makeUser(broke, "owner"), tenantId: broke, role: "owner" } as Actor;
    await db("insert into integrations.phone_numbers(tenant_id, provider_key, e164, status, monthly_credits, ordered_by) values ($1, 'mock', '+15125550177', 'active', 20, $2)", [broke, bo.userId]);
    const bl = await makeLead(broke, bo.userId, "Jenna Ruiz", "+15125550166");
    expect(await S.startCall(bo, meta, { leadId: bl })).toEqual({ ok: false, error: "Your business is out of credits. Ask your owner to top up." });

    const sl = await makeLead(t, rep.userId, "Laura Chen", "+15125550155");
    ok(await S.addSuppression(owner, meta, { value: "(512) 555-0155", reason: "Asked us not to call" }));
    expect(ok(await S.callPanel(rep, sl))!.blocked).toBe("This number is on your do-not-contact list.");
    expect(await S.startCall(rep, meta, { leadId: sl })).toMatchObject({ ok: false });
  });
});

describe("texting", () => {
  it("stays off until the carrier registration is approved, then adds the opt-out line to every text", async () => {
    expect(await S.sendText(rep, meta, { leadId: lead, body: "Hi Maria" })).toMatchObject({ ok: false });
    await expect(as(rep, (q) => I.calling.saveRegistration(q, rep, {}))).rejects.toBeInstanceOf(ForbiddenError);
    const details = { legalName: "Sunrise Calls LLC", displayName: "Sunrise", ein: "12-3456789", entityType: "PRIVATE_PROFIT", vertical: "PROFESSIONAL",
      website: "https://sunrise.example", email: "help@sunrise.example", phone: "+15125550100", street: "1 Main St", city: "Austin", state: "TX", postalCode: "78701",
      useCase: "LOW_VOLUME", description: "Follow-ups with dental clinics that asked us for pricing and demos.", messageFlow: "Clinic staff give their number on our demo form and tick a box to get texts.",
      sample1: "Hi, it’s Sunrise. Your demo is booked for Tuesday.", sample2: "Hi, it’s Sunrise. Here is the pricing you asked for." };
    const reg = await as(owner, (q) => I.calling.saveRegistration(q, owner, details));
    expect(reg.summary).toMatchObject({ einMasked: "••-•••6789" });
    expect(JSON.stringify(reg)).not.toContain("3456789");
    const raw = (await db<{ details_ct: string }>("select details_ct from integrations.texting_registrations where tenant_id = $1", [t]))[0].details_ct;
    expect(raw).not.toContain("Sunrise Calls LLC");

    await expect(platform(owner, (q) => I.calling.submitRegistration(q, owner, t))).rejects.toBeInstanceOf(ForbiddenError);
    await platform(staff, (q) => I.calling.submitRegistration(q, staff, t));
    expect(await audits(t, "texting.registration_submitted")).toHaveLength(1);
    expect(await S.sendText(rep, meta, { leadId: lead, body: "Hi Maria" })).toMatchObject({ ok: false });
    await checkRegistrations();
    expect((await db<{ texting: string }>("select texting from integrations.phone_numbers where id = $1", [numberId]))[0].texting).toBe("approved");

    const before = await credits(t);
    const sent = ok(await S.sendText(rep, meta, { leadId: lead, body: "Hi Maria, pricing is on its way." }));
    expect(sent.segments).toBe(1);
    expect(await credits(t)).toBe(before); // demo texts cost nothing
    const p = ok(await S.callPanel(rep, lead))!;
    expect(p.texts[0].body).toBe(`Hi Maria, pricing is on its way.\n\n${I.OPT_OUT_LINE}`);
    const ct = (await db<{ body_ct: string }>("select body_ct from integrations.texts where lead_id = $1", [lead]))[0].body_ct;
    expect(ct).not.toContain("pricing");
    expect(await audits(t, "text.sent")).toHaveLength(1);
  });

  it("refuses texts and the carrier registration when the business doesn't have SMS switched on", async () => {
    const noSms = { prove: false, launch: true, run: false, sms: false };
    const repNoSms: Actor = { ...rep, products: noSms }, ownerNoSms: Actor = { ...owner, products: noSms };
    expect(await S.sendText(repNoSms, meta, { leadId: lead, body: "Hi Maria" })).toMatchObject({ ok: false });
    await expect(as(ownerNoSms, (q) => I.calling.saveRegistration(q, ownerNoSms, {}))).rejects.toBeInstanceOf(ForbiddenError);
    const p = ok(await S.callPanel(repNoSms, lead))!;
    expect(p.textBlocked).toBe("Texting isn’t switched on for your business. Your owner can ask for SMS in Billing.");
    // With SMS on, the same rep texts as before.
    expect(ok(await S.sendText({ ...rep, products: { ...noSms, sms: true } }, meta, { leadId: lead, body: "Hi again" })).segments).toBe(1);
  });

  it("checks every text like a call on the server: Do Not Call, calling hours and the stricter states' 3 a day", async () => {
    // Texts count as calls (TCPA; FCC 23-107 puts texts under the registry): refused on the server, not only in the panel.
    expect(await S.sendText(rep, meta, { leadId: dncLead, body: "Hi Paul" })).toEqual({ ok: false, error: "This number is on the National Do Not Call Registry." });
    expect(ok(await S.callPanel(rep, dncLead))!.textBlocked).toMatch(/Do Not Call/);
    vi.setSystemTime(new Date("2026-12-04T03:30:00Z")); // 9:30pm in Austin
    const late = await S.sendText(rep, meta, { leadId: lead, body: "Still up?" });
    expect(!late.ok && late.error).toMatch(/outside 8am–9pm/);
    expect(ok(await S.callPanel(rep, lead))!.textBlocked).toMatch(/outside 8am–9pm/);
    vi.setSystemTime(new Date("2026-12-04T00:30:00Z")); // 7:30pm Eastern: Miami (FL) is open until 8pm, not 9pm
    const miami = await makeLead(t, rep.userId, "Ana Silva", "+13055550199");
    for (let i = 0; i < 3; i++) ok(await S.sendText(rep, meta, { leadId: miami, body: `Note ${i + 1}` }));
    const fourth = await S.sendText(rep, meta, { leadId: miami, body: "Note 4" });
    expect(!fourth.ok && fourth.error).toMatch(/3 times in the last 24 hours/);
    expect(await S.startCall(rep, meta, { leadId: miami })).toMatchObject({ ok: false });
    vi.setSystemTime(new Date("2026-12-04T01:10:00Z")); // 8:10pm in Miami
    const afterEight = await S.sendText(rep, meta, { leadId: await makeLead(t, rep.userId, "Luis Diaz", "+13055550198"), body: "Hi Luis" });
    expect(!afterEight.ok && afterEight.error).toMatch(/outside 8am–8pm/);
    vi.setSystemTime(new Date("2026-12-03T19:10:00Z"));
  });

  it("treats a plain-words opt-out as STOP, and leaves ordinary replies alone", () => {
    for (const t of ["Please stop texting me", "don't text me again", "Remove me from your list", "take me off this list", "leave me alone", "STOP"])
      expect(I.keywordOf(t), t).toBe("stop");
    for (const t of ["Can you stop by tomorrow?", "Call me at 3", "Take me to the pricing page", "Not right now", "Yes please"])
      expect(I.keywordOf(t), t).not.toBe("stop");
  });

  it("takes a signed STOP reply from the provider and blocks texts and calls to that person everywhere", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pub = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(12).toString("base64");
    await expect(platform(owner, (q) => I.setWebhookSecret(q, owner, "Telnyx", pub))).rejects.toBeInstanceOf(ForbiddenError);
    await platform(staff, (q) => I.setWebhookSecret(q, staff, "Telnyx", pub));
    const ours = (await db<{ e164: string }>("select e164 from integrations.phone_numbers where id = $1", [numberId]))[0].e164;
    const raw = JSON.stringify({ data: { event_type: "message.received", id: "ev-stop-" + randomUUID(), occurred_at: new Date().toISOString(),
      payload: { id: "msg-" + randomUUID(), direction: "inbound", text: "Stop", from: { phone_number: "+15125550181" }, to: [{ phone_number: ours }] } } });
    const at = Math.floor(Date.now() / 1000);
    const headers = new Headers({ "telnyx-timestamp": String(at), "telnyx-signature-ed25519": sign(null, Buffer.from(`${at}|${raw}`), privateKey).toString("base64") });
    expect(await I.receiveWebhook({ providerKey: "Telnyx", raw: raw + " ", headers })).toMatchObject({ status: 401 });
    expect(await I.receiveWebhook({ providerKey: "Telnyx", raw, headers })).toMatchObject({ status: 200 });
    expect(await I.receiveWebhook({ providerKey: "Telnyx", raw, headers })).toMatchObject({ status: 200, outcome: "duplicate" });
    await dispatchEvents();
    const l = (await db<{ stage: string; lost_reason: string }>("select stage, lost_reason from sales.leads where id = $1", [lead]))[0];
    expect(l).toMatchObject({ stage: "lost", lost_reason: "Opted out by text" });
    expect(ok(await S.callPanel(rep, lead))!.blocked).toBe("This person asked not to be contacted.");
    expect(await S.sendText(rep, meta, { leadId: lead, body: "One more thing" })).toMatchObject({ ok: false });
    expect(await S.startCall(rep, meta, { leadId: lead })).toMatchObject({ ok: false });
    // The shared opt-out list stops every business from calling them too.
    const elsewhere = await makeLead(other, outsider.userId, "Maria Lopez", "+1 512 555 0181");
    expect(ok(await S.callPanel(outsider, elsewhere))!.blocked).toBe("This person asked not to be contacted.");
  });

  it("releases a number only when the owner types its last four digits", async () => {
    const n = (await db<{ e164: string }>("select e164 from integrations.phone_numbers where id = $1", [numberId]))[0];
    await expect(as(rep, (q) => I.calling.releaseNumber(q, rep, { numberId, typed: n.e164.slice(-4) }))).rejects.toBeInstanceOf(ForbiddenError);
    await expect(as(owner, (q) => I.calling.releaseNumber(q, owner, { numberId, typed: "0000" }))).rejects.toThrow(/last four digits/);
    await as(owner, (q) => I.calling.releaseNumber(q, owner, { numberId, typed: n.e164.slice(-4) }));
    expect((await db<{ status: string }>("select status from integrations.phone_numbers where id = $1", [numberId]))[0].status).toBe("released");
    expect(await audits(t, "phone_number.released")).toHaveLength(1);
  });
});

describe("calls on the platform's voice account", () => {
  it("routes a signed hangup to the right business by our leg state, charges the minutes and ignores a forged leg", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    await platform(staff, (q) => I.setWebhookSecret(q, staff, "Telnyx", (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(12).toString("base64")));
    const signed = (body: object) => {
      const raw = JSON.stringify(body), at = Math.floor(Date.now() / 1000);
      return { raw, headers: new Headers({ "telnyx-timestamp": String(at), "telnyx-signature-ed25519": sign(null, Buffer.from(`${at}|${raw}`), privateKey).toString("base64") }) };
    };
    const c = (await db<{ id: string }>(`insert into integrations.calls(tenant_id, lead_id, user_id, provider_key, direction, peer_hash, peer_masked, status, recorded, external_id, agent_leg_id, answered_at, consent_source, consent_at)
      values ($1, $2, $3, 'Telnyx', 'outbound', $4, '••• 0123', 'answered', true, 'v3:lead-x', 'v3:agent-x', $5, 'played', $5) returning id`,
      [t, dncLead, rep.userId, "a".repeat(64), new Date(Date.now() - 61_000)]))[0].id;
    const before = await credits(t);
    const forged = signed({ data: { event_type: "call.hangup", id: "ev-" + randomUUID(), occurred_at: new Date().toISOString(),
      payload: { call_control_id: "v3:someone-else", client_state: encodeState({ tenant: t, call: c, leg: "lead" }), hangup_cause: "normal_clearing" } } });
    expect(await I.receiveWebhook({ providerKey: "Telnyx", ...forged })).toMatchObject({ status: 200 });
    expect((await db<{ status: string }>("select status from integrations.calls where id = $1", [c]))[0].status).toBe("answered");
    const wrongTenant = signed({ data: { event_type: "call.hangup", id: "ev-" + randomUUID(), occurred_at: new Date().toISOString(),
      payload: { call_control_id: "v3:lead-x", client_state: encodeState({ tenant: other, call: c, leg: "lead" }), hangup_cause: "normal_clearing" } } });
    await I.receiveWebhook({ providerKey: "Telnyx", ...wrongTenant });
    expect((await db<{ status: string }>("select status from integrations.calls where id = $1", [c]))[0].status).toBe("answered");
    const real = signed({ data: { event_type: "call.hangup", id: "ev-" + randomUUID(), occurred_at: new Date().toISOString(),
      payload: { call_control_id: "v3:lead-x", client_state: encodeState({ tenant: t, call: c, leg: "lead" }), hangup_cause: "normal_clearing" } } });
    expect(await I.receiveWebhook({ providerKey: "Telnyx", ...real })).toMatchObject({ status: 200 });
    const row = (await db<{ status: string; duration_sec: number; credits: number }>("select status, duration_sec, credits from integrations.calls where id = $1", [c]))[0];
    expect(row).toMatchObject({ status: "completed", duration_sec: 61, credits: 6 });
    expect(await credits(t)).toBe(before - 6);
  });
});

describe("tenant isolation", () => {
  it("keeps calls, recordings, texts, numbers and registrations inside their business", async () => {
    for (const table of ["calls", "call_recordings", "texts", "phone_numbers", "texting_registrations", "telephony_accounts"]) {
      const theirs = await as(outsider, async (q) => (await q.query<{ n: number }>(`select count(*)::int n from integrations.${table} where tenant_id = $1`, [t])).rows[0].n);
      expect(theirs, table).toBe(0);
    }
    const dnc = await as(owner, async (q) => (await q.query<{ n: number }>("select count(*)::int n from integrations.national_dnc")).rows[0].n);
    expect(dnc).toBe(0);
  });
});
