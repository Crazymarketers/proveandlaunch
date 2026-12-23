import { describe, it, expect, beforeAll } from "vitest";
import * as M from "@/products/messaging/messaging";
import type { Actor } from "@/platform/identity/permissions";
import { muLaw, pcmWavToPhone, phoneWav, PHONE_RATE, toPhoneRate } from "@/products/messaging/messaging/phone-audio";
import { asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/*
 * Recorded voice in any format, stored as phone-quality WAV (owner, 22 Dec 2026). The browser decodes the file and
 * writes 8 kHz mono mu-law WAV (phone-audio.ts); a plain WAV that reaches the server is converted the same way. Checks:
 * the mu-law encoder matches G.711, the file is a WAV our own reader accepts and times right, conversion makes a CD
 * quality WAV twelve times smaller, a lying header can't make the converter read past the end, and an upload is stored
 * converted, still encrypted, and only for its business.
 */

const meta = { ip: "203.0.113.124", userAgent: "vitest phone audio" };
const SMS = { prove: false, launch: true, run: false, sms: true };
const ok = <T>(r: M.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };

/** A plain PCM 16-bit WAV of a 440 Hz tone, `ch` channels at `rate`, `seconds` long. */
function pcm(rate: number, seconds: number, ch = 1): Uint8Array {
  const frames = rate * seconds, data = frames * ch * 2, b = new Uint8Array(44 + data), v = new DataView(b.buffer);
  const put = (at: number, s: string) => b.set([...s].map((c) => c.charCodeAt(0)), at);
  put(0, "RIFF"); v.setUint32(4, 36 + data, true); put(8, "WAVE"); put(12, "fmt "); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, ch, true); v.setUint32(24, rate, true); v.setUint32(28, rate * ch * 2, true); v.setUint16(32, ch * 2, true); v.setUint16(34, 16, true);
  put(36, "data"); v.setUint32(40, data, true);
  for (let i = 0; i < frames; i++) for (let c = 0; c < ch; c++) v.setInt16(44 + (i * ch + c) * 2, Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 12000), true);
  return b;
}

describe("phone-quality WAV", () => {
  it("encodes samples as standard G.711 mu-law", () => {
    expect(muLaw(0)).toBe(0xff);
    expect(muLaw(1)).toBe(0x80);
    expect(muLaw(-1)).toBe(0x00);
    expect(muLaw(Number.NaN)).toBe(0xff);
    // Louder samples get smaller codes on the positive side, and the sign bit splits the halves.
    expect(muLaw(0.5)).toBeLessThan(muLaw(0.1));
    expect(muLaw(-0.5) & 0x80).toBe(0);
  });
  it("writes a WAV our own reader accepts and times right", () => {
    const file = phoneWav(new Float32Array(PHONE_RATE * 3));
    expect(M.audioInfo(file)).toEqual({ mime: "audio/wav", seconds: 3 });
    expect(file.length).toBe(58 + PHONE_RATE * 3);
  });
  it("turns a CD-quality stereo WAV into one about twelve times smaller, the same length", () => {
    const cd = pcm(44100, 2, 2);
    const phone = pcmWavToPhone(cd)!;
    expect(M.audioInfo(phone)).toEqual({ mime: "audio/wav", seconds: 2 });
    expect(cd.length / phone.length).toBeGreaterThan(10);
    expect(toPhoneRate(new Float32Array(16000), 16000).length).toBe(8000);
  });
  it("reads only the bytes really there when a header lies, and refuses what isn't plain PCM", () => {
    const short = pcm(8000, 1).slice(0, 1000);
    const phone = pcmWavToPhone(short)!;
    expect(phone.length).toBeLessThan(1000);
    const odd = pcm(8000, 1); new DataView(odd.buffer).setUint16(20, 3, true); // float WAV
    expect(pcmWavToPhone(odd)).toBeNull();
    expect(pcmWavToPhone(new Uint8Array(100))).toBeNull();
    // A mu-law WAV must be exactly the phone format to be accepted.
    const bad = phoneWav(new Float32Array(800)); new DataView(bad.buffer).setUint32(24, 16000, true);
    expect(M.audioInfo(bad)).toBeNull();
  });
});

describe("uploads are stored as phone-quality WAV", () => {
  let owner: Actor, other: Actor;
  beforeAll(async () => {
    process.env.RECORDINGS_ENCRYPTION_KEY ??= Buffer.alloc(32, 11).toString("base64");
    const t = await makeTenant("Phone Audio Ltd"), o = await makeTenant("Other Audio Ltd");
    await asOwner("update identity.tenants set products = $2 where id = any($1)", [[t, o], JSON.stringify(SMS)]);
    owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner", products: SMS };
    other = { userId: await makeUser(o, "owner"), tenantId: o, role: "owner", products: SMS };
  });
  it("converts a plain WAV on the server and keeps it encrypted, for its business only", async () => {
    const original = pcm(22050, 3);
    const id = ok(await M.uploadVoiceFile(owner, meta, { name: "Shop greeting", bytes: original })).id;
    const [row] = await asOwner<{ mime: string; bytes: number; seconds: number; enc: Buffer }>(
      "select mime, bytes, seconds, audio_enc enc from messaging.voice_clips where id = $1", [id]);
    expect(row).toMatchObject({ mime: "audio/wav", bytes: 58 + PHONE_RATE * 3, seconds: 3 });
    expect(row.bytes).toBeLessThan(original.length / 4);
    expect(row.enc.includes(Buffer.from("RIFF"))).toBe(false);
    expect((await M.myVoiceClips(other)).some((c) => c.id === id)).toBe(false);
  });
  it("stores only the sound of a file that skipped the browser: no extra chunks, tags or hidden bytes (S-421)", async () => {
    const clean = phoneWav(new Float32Array(PHONE_RATE));
    const junk = new TextEncoder().encode("<html>hidden</html>");
    const withJunk = new Uint8Array(clean.length + junk.length); withJunk.set(clean); withJunk.set(junk, clean.length);
    const wavId = ok(await M.uploadVoiceFile(owner, meta, { name: "Junk WAV", bytes: withJunk })).id;
    // An MP3 with an ID3 tag in front and bytes after its last whole frame.
    const frame = 417, mp3 = new Uint8Array(10 + 20 + frame * 40 + junk.length);
    mp3.set([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 20]);
    for (let i = 0; i < 40; i++) mp3.set([0xff, 0xfb, 0x90, 0x00], 30 + i * frame);
    mp3.set(junk, 30 + frame * 40);
    expect(M.audioInfo(mp3)).toBeNull(); // our reader refuses trailing bytes, so the test file is cut back to frames first
    const framesOnly = mp3.slice(0, 30 + frame * 40);
    const mp3Id = ok(await M.uploadVoiceFile(owner, meta, { name: "Tagged MP3", bytes: framesOnly })).id;
    const rows = await asOwner<{ id: string; bytes: number }>("select id::text, bytes from messaging.voice_clips where id = any($1)", [[wavId, mp3Id]]);
    expect(rows.find((r) => r.id === wavId)!.bytes).toBe(clean.length);
    expect(rows.find((r) => r.id === mp3Id)!.bytes).toBe(frame * 40);
  });
  it("keeps an already-converted file as it is", async () => {
    const file = phoneWav(new Float32Array(PHONE_RATE * 2));
    const id = ok(await M.uploadVoiceFile(owner, meta, { name: "Converted", bytes: file })).id;
    const [row] = await asOwner<{ bytes: number; seconds: number }>("select bytes, seconds from messaging.voice_clips where id = $1", [id]);
    expect(row).toEqual({ bytes: file.length, seconds: 2 });
  });
});
