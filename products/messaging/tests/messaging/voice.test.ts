import { describe, it, expect, beforeAll } from "vitest";
import * as M from "@/products/messaging/messaging";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { mockVoiceCalls } from "@/platform/integrations/adapters/mock-voice-broadcast";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, STAFF_ACTOR, asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/*
 * BetaSMS spec phase 5a (migration 0101): voice SMS. Isolation and who sees a send first, then that nobody starts a
 * send without paying, the price, the job (hours, opt-outs, outcomes) and "send again".
 */

const meta = { ip: "203.0.113.97", userAgent: "vitest voice" };
const SMS = { prove: false, launch: true, run: false, sms: true };
const ok = <T>(r: M.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
/** A fresh Nigerian number ending in `last`, so the shared opt-out list other tests write to can't drop it. */
const rnd = (last = "1") => `234803${String(Math.floor(Math.random() * 1e6)).padStart(6, "0")}${last}`;
const NOON = new Date("2026-12-21T11:00:00Z"); // 12:00 Lagos
const NIGHT = new Date("2026-12-21T22:00:00Z"); // 23:00 Lagos

let t: string, other: string, owner: Actor, lead: Actor, member: Actor, member2: Actor, otherOwner: Actor, admin: Actor;
const person = async (tenant: string, role: Actor["role"]): Promise<Actor> => ({ userId: await makeUser(tenant, role), tenantId: tenant, role, products: SMS });

beforeAll(async () => {
  process.env.RECORDINGS_ENCRYPTION_KEY ??= Buffer.alloc(32, 11).toString("base64");
  t = await makeTenant("Voice Ltd"); other = await makeTenant("Other Voice Ltd");
  await asOwner("update identity.tenants set products = $2 where id = any($1)", [[t, other], JSON.stringify(SMS)]);
  owner = await person(t, "owner"); lead = await person(t, "marketing_lead"); member = await person(t, "marketing_member"); member2 = await person(t, "marketing_member");
  otherOwner = await person(other, "owner");
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  await asOwner("insert into messaging.sms_allowances(tenant_id, user_id, kind, set_by) values ($1, $2, 'unlimited', $3)", [t, member.userId, owner.userId]);
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id) values ($1, 1000, 'test top-up', 'purchase', null)", [t]);
  ok(await M.saveVoicePrice(admin, meta, { prefix: "234", label: "Nigeria", credits: 2 }));
});

describe("voice messages and prices: who may", () => {
  it("keeps saved messages inside the business and needs SMS sending", async () => {
    const id = ok(await M.saveVoiceText(member, meta, { name: "Promo", text: "Hello, our sale starts on Friday. Visit us.", language: "en", voice: "female" })).id;
    expect((await M.myVoiceClips(owner)).map((c) => c.id)).toContain(id);
    expect((await M.myVoiceClips(otherOwner)).map((c) => c.id)).not.toContain(id);
    await expect(M.myVoiceClips({ ...member, products: { ...SMS, sms: false } })).rejects.toBeInstanceOf(ForbiddenError);
    // Staff can't read a business's voice messages outside a support session.
    expect((await withPlatform(STAFF_ACTOR, async (q) => (await q.query("select 1 from messaging.voice_clips where id = $1", [id])).rows)).length).toBe(0);
  });

  it("lets only the console set prices, and a business read them", async () => {
    await expect(M.saveVoicePrice(owner, meta, { prefix: "234", label: "x", credits: 1 })).rejects.toBeInstanceOf(ForbiddenError);
    expect((await M.myVoicePrices(member)).find((p) => p.prefix === "234")?.priceUcrPer30s).toBe(2_000_000);
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query("update messaging.voice_prices set price_ucr_per_30s = 1"))).resolves.toMatchObject({ rowCount: 0 });
  });

  it("checks an upload by its bytes: MP3 or WAV only, and times it from the whole file, not its first header (S-296)", () => {
    expect(M.audioInfo(wav(16000, 5))).toEqual({ mime: "audio/wav", seconds: 5 });
    // A header claiming a huge byte rate (so 1 MB "plays for 1 second") is refused: it doesn't add up.
    const fake = wav(16000, 5); new DataView(fake.buffer).setUint32(28, 1_000_000, true);
    expect(M.audioInfo(fake)).toBeNull();
    expect(M.audioInfo(mp3(382))).toEqual({ mime: "audio/mpeg", seconds: 10 });
    // A 320 kbps first frame followed by anything that isn't a frame is not an MP3.
    const tricked = new Uint8Array(1_000_000); tricked.set([0xff, 0xfb, 0xe0, 0x00]);
    expect(M.audioInfo(tricked)).toBeNull();
    // Low bit-rate frames all the way through are timed honestly: 1 MB at 32 kbps plays for over four minutes.
    const long = mp3(Math.floor(1_000_000 / 104), 0x10);
    expect(M.audioInfo(long)!.seconds).toBeGreaterThan(M.VOICE_MAX_SECONDS);
    expect(M.audioInfo(new TextEncoder().encode("<html>not audio</html>"))).toBeNull();
  });

  it("prices read-out text by how a voice says it: digits one by one (S-296)", async () => {
    expect(M.ttsSeconds("Hello there")).toBe(2);
    expect(M.ttsSeconds("1".repeat(600))).toBeGreaterThan(M.VOICE_MAX_SECONDS);
    expect((await M.saveVoiceText(member, meta, { name: "Digits", text: "0".repeat(300), language: "en", voice: "male" })).ok).toBe(false);
    const { spokenWordsEstimate } = await import("@/app/sms/voice/words");
    for (const x of ["Call 0803 123 4567 now", "Supercalifragilistic offer", "a b c"]) expect(spokenWordsEstimate(x)).toBe(M.spokenWords(x));
  });
});

/** A plain PCM mono 16-bit WAV of `seconds` at `rate`, with fmt and data chunks. */
function wav(rate: number, seconds: number): Uint8Array {
  const data = rate * 2 * seconds, b = new Uint8Array(44 + data), v = new DataView(b.buffer);
  const put = (at: number, s: string) => b.set([...s].map((c) => c.charCodeAt(0)), at);
  put(0, "RIFF"); v.setUint32(4, 36 + data, true); put(8, "WAVE"); put(12, "fmt "); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  put(36, "data"); v.setUint32(40, data, true);
  return b;
}
/** `frames` MPEG-1 Layer III frames at 44.1 kHz; `rateByte` 0x90 is 128 kbps (417 bytes a frame), 0x10 is 32 kbps (104). */
function mp3(frames: number, rateByte = 0x90): Uint8Array {
  const len = Math.floor((144 * (rateByte === 0x90 ? 128_000 : 32_000)) / 44100), b = new Uint8Array(frames * len);
  for (let i = 0; i < frames; i++) b.set([0xff, 0xfb, rateByte, 0x00], i * len);
  return b;
}

describe("voice sends", () => {
  let clip: string, send: string;
  const nums = [rnd("1"), rnd("2"), rnd("7"), rnd("9")];

  it("makes a draft only the maker and the SMS managers see", async () => {
    clip = ok(await M.saveVoiceText(member, meta, { name: "Sale", text: "Our sale starts on Friday. Come early for the best prices.", language: "en", voice: "male" })).id;
    send = ok(await M.createVoiceSend(member, meta, { name: "Friday sale", clipId: clip, numbers: [...nums, "not a number", nums[0]], consent: true })).id;
    expect((await M.myVoiceSends(member)).map((s) => s.id)).toContain(send);
    expect((await M.myVoiceSends(owner)).map((s) => s.id)).toContain(send);
    expect((await M.myVoiceSends(lead)).map((s) => s.id)).toContain(send);
    expect((await M.myVoiceSends(member2)).map((s) => s.id)).not.toContain(send);
    expect(await M.getVoiceSend(otherOwner, send)).toBeNull();
    expect((await M.getVoiceSend(member, send))!.recipients).toBe(4);
    expect((await M.createVoiceSend(member, meta, { name: "x", clipId: clip, numbers: [rnd()], consent: false })).ok).toBe(false);
  });

  it("never lets a business start a send without paying, or read which provider carried a call", async () => {
    const asMember = (sql: string, a: unknown[] = []) => withTenant({ tenantId: t, userId: member.userId, role: "marketing_member" }, (q) => q.query(sql, a));
    await expect(asMember("update messaging.voice_campaigns set status = 'running' where id = $1", [send])).rejects.toThrow();
    await expect(asMember("update messaging.voice_campaigns set charged_credits = 0 where id = $1", [send])).rejects.toThrow();
    await expect(asMember("select via from messaging.voice_calls limit 1")).rejects.toThrow();
    await expect(withTenant({ tenantId: t, userId: member2.userId, role: "marketing_member" }, (q) => q.query("select messaging.start_voice_campaign($1)", [send]))).rejects.toThrow(/not found/);
  });

  it("shows the cost, then charges it once when started", async () => {
    const cost = (await M.voiceSendCost(member, send))!;
    expect(cost.blocks).toBe(1);
    expect(cost.totalCredits).toBe(8);
    const before = (await db<{ b: number }>("select sum(delta)::int b from billing.credit_ledger where tenant_id = $1", [t]))[0].b;
    expect(ok(await M.startVoiceSend(member, meta, { id: send })).credits).toBe(8);
    const after = (await db<{ b: number }>("select sum(delta)::int b from billing.credit_ledger where tenant_id = $1", [t]))[0].b;
    expect(before - after).toBe(8);
    expect((await M.startVoiceSend(member, meta, { id: send })).ok).toBe(false);
    expect((await db("select 1 from billing.credit_ledger where tenant_id = $1 and op = 'sms_voice'", [t])).length).toBe(1);
  });

  it("refuses a number with no price and a send the balance doesn't cover", async () => {
    const abroad = ok(await M.createVoiceSend(owner, meta, { name: "Abroad", clipId: clip, numbers: ["+447700900123"], consent: true })).id;
    expect((await M.startVoiceSend(owner, meta, { id: abroad })).ok).toBe(false);
    const big = ok(await M.createVoiceSend(owner, meta, { name: "Big", clipId: clip, numbers: Array.from({ length: 600 }, () => rnd()), consent: true })).id;
    const r = await M.startVoiceSend(owner, meta, { id: big });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/balance/);
  });

  it("rings only in promotional hours, records outcomes, and finishes the send", async () => {
    expect(M.inVoiceHours(NOON)).toBe(true);
    expect(M.inVoiceHours(NIGHT)).toBe(false);
    const night = await M.runVoiceCalls(NIGHT);
    expect(night.placed).toBe(0);
    let r = await M.runVoiceCalls(NOON);
    expect(r.placed).toBeGreaterThanOrEqual(4);
    expect([...mockVoiceCalls.values()].filter((c) => nums.includes(c.to))).toHaveLength(4);
    // Outcomes are asked for 30 seconds after a call is placed.
    await asOwner("update messaging.voice_calls set placed_at = now() - interval '1 minute' where campaign_id = $1", [send]);
    r = await M.runVoiceCalls(NIGHT);
    expect(r.ended).toBeGreaterThanOrEqual(4);
    const s = (await M.getVoiceSend(member, send))!;
    expect(s.status).toBe("done");
    expect(s.counts).toMatchObject({ answered: 2, no_answer: 1, failed: 1 });
  });

  it("sends again only to those who didn't answer, as a new draft charged when started", async () => {
    const again = ok(await M.resendVoice(member, meta, { id: send }));
    expect(again.numbers).toBe(2);
    const d = (await M.getVoiceSend(member, again.id))!;
    expect(d.status).toBe("draft");
    expect(d.resendOf).toBe(send);
    expect(d.calls.map((c) => c.to).sort()).toEqual([nums[2], nums[3]].sort());
  });

  it("leaves out someone who opted out after the send was made", async () => {
    const n = rnd("3");
    const id = ok(await M.createVoiceSend(owner, meta, { name: "Opt", clipId: clip, numbers: [n], consent: true })).id;
    ok(await M.startVoiceSend(owner, meta, { id }));
    const { recordOptOut } = await import("@/platform/privacy");
    await withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => recordOptOut(q, { phone: `+${n}`, note: "test" }));
    await M.runVoiceCalls(NOON);
    expect((await M.getVoiceSend(owner, id))!.counts.opted_out).toBe(1);
    expect([...mockVoiceCalls.values()].some((c) => c.to === n)).toBe(false);
  });

  it("stops calling a business whose voice or sending is switched off, and refuses to start (S-297)", async () => {
    const id = ok(await M.createVoiceSend(owner, meta, { name: "Off", clipId: clip, numbers: [rnd("1")], consent: true })).id;
    ok(await M.startVoiceSend(owner, meta, { id }));
    await asOwner("insert into messaging.business_features(tenant_id, off, updated_by) values ($1, '{voice}', $1) on conflict (tenant_id) do update set off = '{voice}'", [t]);
    try {
      await M.runVoiceCalls(NOON);
      expect((await M.getVoiceSend(owner, id))!.counts.waiting).toBe(1);
      const d = await M.createVoiceSend(owner, meta, { name: "Off 2", clipId: clip, numbers: [rnd("1")], consent: true });
      expect(d.ok).toBe(false);
      await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query("select messaging.start_voice_campaign($1)", [id]))).rejects.toThrow();
    } finally {
      await asOwner("update messaging.business_features set off = '{}' where tenant_id = $1", [t]);
    }
  });

  it("keeps a send's record: no deleting it, no changing its count, no numbers after it starts (S-298)", async () => {
    const asOwnerRole = (sql: string, a: unknown[] = []) => withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query(sql, a));
    await expect(asOwnerRole("delete from messaging.voice_calls where campaign_id = $1", [send])).rejects.toThrow();
    await expect(asOwnerRole("delete from messaging.voice_campaigns where id = $1", [send])).rejects.toThrow();
    const d = ok(await M.createVoiceSend(owner, meta, { name: "Count", clipId: clip, numbers: [rnd("1"), rnd("1")], consent: true })).id;
    await expect(asOwnerRole("update messaging.voice_campaigns set recipients = 1 where id = $1", [d])).rejects.toThrow();
    expect(ok(await M.startVoiceSend(owner, meta, { id: d })).credits).toBe(4);
    await expect(asOwnerRole("insert into messaging.voice_calls(campaign_id, tenant_id, msisdn) values ($1, $2, 2348030000009)", [d, t])).rejects.toThrow();
  });

  it("keeps the job's functions to the scheduled job", async () => {
    await expect(withPlatform({ userId: admin.userId }, (q) => q.query("select * from messaging.claim_voice_calls(1)"))).rejects.toThrow(/scheduled job/);
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query("select messaging.set_voice_call(1, 'answered', null, null, 1)"))).rejects.toThrow();
  });
});

describe("voice words in the browser", () => {
  it("keeps the screen's language list the same as the server's", async () => {
    const { VOICE_LANGUAGE_WORDS } = await import("@/app/sms/voice/words");
    expect(VOICE_LANGUAGE_WORDS).toEqual(M.VOICE_LANGUAGES);
  });
});
