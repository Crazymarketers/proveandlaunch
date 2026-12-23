/**
 * Voice SMS (BetaSMS spec phase 5, migration 0101): "buy voice SMS, resend, save voice".
 *
 * A business saves voice messages (words a voice reads out, or a recording it uploads), sends one to a list of numbers
 * it has consent for, pays for it up front (debit before delivery, no refunds: owner's rule of 11 Dec 2026), sees who
 * answered, and sends again to those who didn't. The scheduled job rings the numbers through whichever voice providers
 * are switched on (platform/integrations: one contract, failover between providers) only between 08:00 and 20:00 Lagos
 * time, checking the shared opt-out list again just before each batch.
 *
 * Separate from index.ts because a voice send never goes through the SMS gateway: no SMPP, no parts, its own price.
 * Who sees a send is row-level security (the maker and the SMS managers); starting is only the definer
 * messaging.start_voice_campaign, which charges in the same statement.
 */
import "server-only";
import { z } from "zod";
import type { Queryable } from "@/shared/db/client";
import type { Actor } from "@/platform/identity";
import { optedOutPeople } from "@/platform/privacy";
import { placeVoiceCall, voiceCallStatus, voiceOn, VoiceUnavailable, type VoiceAudio } from "@/platform/integrations";
import { decryptVoiceClip, encryptVoiceClip, recordingsKeyReady } from "@/shared/security/crypto";
import { SYSTEM_USER_ID, withPlatform, withSystem } from "@/shared/db/tenant";
import { audit, countMine } from "@/shared/security/audit";
import { balance } from "@/platform/billing";
import { asBusiness, asPlatform } from "./access";
import { allowanceRefusal } from "./allowances";
import { normaliseMsisdn } from "./numbers";
import { muLawData, muLawWav, pcmWavToPhone } from "./phone-audio";
import { featureRefusal } from "./features";
import { assertWritable, ReadOnlyAccount } from "@/platform/billing";
import type { Meta, Result } from "./index";

const fail = (error: string, field?: string): { ok: false; error: string; field?: string } => ({ ok: false, error, ...(field ? { field } : {}) });
const meta4 = (m: Meta) => ({ ip: m.ip.slice(0, 100), userAgent: m.userAgent.slice(0, 400) });
const UCR = 1_000_000;

/** Longest voice message: two minutes (a broadcast nobody listens to past that, and it keeps prices predictable). */
export const VOICE_MAX_SECONDS = 120;
/** Biggest recording accepted (MP3 or WAV). */
export const VOICE_MAX_BYTES = 1_048_576;
/** Most numbers in one voice send. */
export const VOICE_MAX_NUMBERS = 50_000;
/** Saved voice messages per business. */
export const VOICE_CLIPS_MAX = 50;
/** The languages a read-out message can be in (what the providers we'd use offer for Nigeria first). */
export const VOICE_LANGUAGES = { en: "English", pcm: "Pidgin", yo: "Yoruba", ha: "Hausa", ig: "Igbo", fr: "French" } as const;
/** Calls the job places in one run. */
const CALLS_PER_RUN = 100;
/** Drafts a business may hold at once (each can carry 50,000 numbers), and new sends a person may make in an hour (S-305). */
export const VOICE_DRAFTS_MAX = 20;
const VOICE_SENDS_PER_HOUR = 30;

/** Why a new draft can't be made now, or null (S-305). */
async function draftRefusal(q: Queryable, tenantId: string): Promise<string | null> {
  const off = await featureRefusal(q, tenantId, "voice");
  if (off) return off;
  await q.query("select pg_advisory_xact_lock(hashtextextended('messaging.voice_drafts:' || $1, 0))", [tenantId]);
  const n = Number((await q.query<{ n: string }>("select count(*)::text n from messaging.voice_campaigns where tenant_id = $1 and status = 'draft'", [tenantId])).rows[0].n);
  if (n >= VOICE_DRAFTS_MAX) return `You have ${VOICE_DRAFTS_MAX} voice drafts. Start or cancel one first.`;
  if (await countMine(q, "sms.voice_send_made", 60) >= VOICE_SENDS_PER_HOUR) return "You’ve made a lot of voice sends this hour. Wait a little, then try again.";
  return null;
}
/** Words read per second, to estimate how long a read-out message plays. */
const WORDS_PER_SECOND = 2.5;

// ---------- Saved voice messages ----------

/** A saved voice message. */
export type VoiceClip = { id: string; name: string; kind: "tts" | "file"; text: string | null; language: keyof typeof VOICE_LANGUAGES; voice: "female" | "male"; seconds: number; createdAt: Date };

/** The business's saved voice messages, newest first (sms.send). */
export function myVoiceClips(actor: Actor): Promise<VoiceClip[]> {
  return asBusiness(actor, "sms.send", async (q, tenantId) => (await q.query(`select id::text, name, kind, tts_text, language, voice, seconds, created_at
      from messaging.voice_clips where tenant_id = $1 and deleted_at is null order by created_at desc limit ${VOICE_CLIPS_MAX}`, [tenantId])).rows
    .map((r) => ({ id: r.id, name: r.name, kind: r.kind, text: r.tts_text, language: r.language, voice: r.voice, seconds: r.seconds, createdAt: r.created_at })));
}

/**
 * How long a read-out message plays, at the longest it could (whole seconds, at least 2). A voice reads digits one by
 * one and spells long runs of letters, so each digit counts as a word and so does every 8 characters of a long word:
 * "0803 1234 567" is 11 words, not 3. The price comes from this, so it must never come out short (S-296).
 * Exported for tests and kept the same as the screen's estimate (app/sms/voice/words.ts).
 */
export const ttsSeconds = (text: string) => Math.max(2, Math.ceil(spokenWords(text) / WORDS_PER_SECOND) + 1);
/** Words as a voice would say them (see ttsSeconds). */
export const spokenWords = (text: string) => text.trim().split(/\s+/).filter(Boolean)
  .reduce((n, w) => n + Math.max(1, (w.match(/[0-9]/g)?.length ?? 0) + Math.ceil(w.replace(/[0-9]/g, "").length / 8)), 0);

// MPEG-1 Layer III bit rates (kbit/s) by the frame header's index, and sample rates (Hz).
const MP3_KBPS = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MP3_HZ = [44100, 48000, 32000];
/**
 * What an uploaded file is and how long it plays, from its own bytes (never its name or the first header alone, S-296):
 * a WAV must be plain PCM whose header adds up (byte rate = rate x channels x bits / 8) and is timed by its data;
 * an MP3 is walked frame by frame from the first to the last (1,152 samples each), and anything between frames that
 * isn't a frame makes it "not an MP3". Null when it is neither. Exported for tests.
 */
export function audioInfo(b: Uint8Array): { mime: "audio/mpeg" | "audio/wav"; seconds: number } | null {
  const ascii = (at: number, n: number) => String.fromCharCode(...b.subarray(at, at + n));
  const u16 = (at: number) => b[at] | (b[at + 1] << 8);
  const u32 = (at: number) => (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;
  if (b.length > 44 && ascii(0, 4) === "RIFF" && ascii(8, 4) === "WAVE") return wavInfo(b, ascii, u16, u32);
  let at = 0;
  if (ascii(0, 3) === "ID3" && b.length > 10) at = 10 + ((b[6] & 0x7f) << 21 | (b[7] & 0x7f) << 14 | (b[8] & 0x7f) << 7 | (b[9] & 0x7f));
  let samples = 0, hz = 0, frames = 0;
  while (at + 4 <= b.length) {
    // An ID3v1 tag ("TAG", 128 bytes) may close the file.
    if (b.length - at === 128 && ascii(at, 3) === "TAG") break;
    // MPEG-1 Layer III frame sync: 11 bits set, version 1, layer 3.
    if (b[at] !== 0xff || (b[at + 1] & 0xfe) !== 0xfa) return null;
    const kbps = MP3_KBPS[b[at + 2] >> 4], rate = MP3_HZ[(b[at + 2] >> 2) & 3];
    if (!kbps || !rate) return null;
    const len = Math.floor((144 * kbps * 1000) / rate) + ((b[at + 2] >> 1) & 1);
    // The last frame may be cut short by an editor; anything else that runs past the end isn't an MP3.
    if (at + len > b.length && frames === 0) return null;
    samples += 1152; hz = rate; frames++;
    at += len;
  }
  return frames ? { mime: "audio/mpeg", seconds: Math.max(1, Math.ceil(samples / hz)) } : null;
}

/** [b] rebuilt from its audio alone (see uploadVoiceFile), or null if nothing playable is left. */
function rebuiltAudio(b: Uint8Array, mime: "audio/mpeg" | "audio/wav"): Uint8Array | null {
  if (mime === "audio/wav") {
    const pcm = pcmWavToPhone(b);
    if (pcm) return pcm;
    const codes = muLawData(b);
    return codes && codes.length ? muLawWav(codes) : null;
  }
  let at = 0;
  if (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33 && b.length > 10) at = 10 + ((b[6] & 0x7f) << 21 | (b[7] & 0x7f) << 14 | (b[8] & 0x7f) << 7 | (b[9] & 0x7f));
  const start = at;
  // Whole frames only, the same frame rules as audioInfo; a cut-short last frame and an ID3v1 tag are left out.
  while (at + 4 <= b.length && b[at] === 0xff && (b[at + 1] & 0xfe) === 0xfa) {
    const kbps = MP3_KBPS[b[at + 2] >> 4], rate = MP3_HZ[(b[at + 2] >> 2) & 3];
    if (!kbps || !rate) break;
    const len = Math.floor((144 * kbps * 1000) / rate) + ((b[at + 2] >> 1) & 1);
    if (at + len > b.length) break;
    at += len;
  }
  return at > start ? b.slice(start, at) : null;
}

/** A WAV's length from its fmt and data chunks; null unless it is plain PCM or phone mu-law with a header that adds up. */
function wavInfo(b: Uint8Array, ascii: (at: number, n: number) => string, u16: (at: number) => number, u32: (at: number) => number) {
  let at = 12, fmt: { ch: number; rate: number; byteRate: number; bits: number } | null = null;
  while (at + 8 <= b.length) {
    const id = ascii(at, 4), size = u32(at + 4);
    if (id === "fmt " && size >= 16) {
      fmt = { ch: u16(at + 10), rate: u32(at + 12), byteRate: u32(at + 16), bits: u16(at + 22) };
      // Phone-quality mu-law (format 7, phone-audio.ts) is the stored form: 8 kHz, mono, 8 bits, exactly.
      if (u16(at + 8) === 7) {
        if (fmt.ch !== 1 || fmt.rate !== 8000 || fmt.bits !== 8 || fmt.byteRate !== 8000) return null;
      } else if (u16(at + 8) !== 1 || fmt.ch < 1 || fmt.ch > 2 || fmt.rate < 8000 || fmt.rate > 48000 || ![8, 16].includes(fmt.bits)
        || fmt.byteRate !== (fmt.rate * fmt.ch * fmt.bits) / 8) return null;
    } else if (id === "data") {
      if (!fmt) return null;
      // A data chunk that claims more than the file holds is timed by what is really there.
      const bytes = Math.min(size, b.length - at - 8);
      return { mime: "audio/wav" as const, seconds: Math.max(1, Math.ceil(bytes / fmt.byteRate)) };
    }
    at += 8 + size + (size & 1);
  }
  return null;
}

const ClipName = z.string().trim().min(1, "Give it a name.").max(80, "Keep the name to 80 characters.");
const TtsClip = z.object({
  name: ClipName,
  text: z.string().trim().min(3, "Write what the voice should say.").max(600, "Keep it to 600 characters (about two minutes)."),
  language: z.enum(Object.keys(VOICE_LANGUAGES) as [keyof typeof VOICE_LANGUAGES], { message: "Choose a language." }),
  voice: z.enum(["female", "male"], { message: "Choose a voice." }),
}).strict();

/** Whether the business may save one more voice message; takes a per-business lock so saves at once can't pass it (S-305). */
async function underClipLimit(q: Queryable, tenantId: string): Promise<boolean> {
  await q.query("select pg_advisory_xact_lock(hashtextextended('messaging.voice_clips:' || $1, 0))", [tenantId]);
  return Number((await q.query<{ n: string }>("select count(*)::text n from messaging.voice_clips where tenant_id = $1 and deleted_at is null", [tenantId])).rows[0].n) < VOICE_CLIPS_MAX;
}

/** Saves a message a voice reads out (sms.send). Audited. */
export function saveVoiceText(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ id: string }>> {
  const p = TtsClip.safeParse(input);
  if (!p.success) return Promise.resolve(fail(p.error.issues[0].message, String(p.error.issues[0].path[0] ?? "")));
  const seconds = ttsSeconds(p.data.text);
  if (seconds > VOICE_MAX_SECONDS) return Promise.resolve(fail("That would play for over two minutes. Shorten it.", "text"));
  return asBusiness(actor, "sms.send", async (q, tenantId) => {
    if (!await underClipLimit(q, tenantId)) return fail(`You have ${VOICE_CLIPS_MAX} saved voice messages. Delete one first.`);
    const id = (await q.query<{ id: string }>(`insert into messaging.voice_clips(tenant_id, name, kind, tts_text, language, voice, seconds, created_by)
      values ($1,$2,'tts',$3,$4,$5,$6,app.current_user_id()) returning id::text`, [tenantId, p.data.name, p.data.text, p.data.language, p.data.voice, seconds])).rows[0].id;
    await audit(q, { action: "sms.voice_saved", targetType: "voice_clip", targetId: id, ...meta4(meta), metadata: { kind: "tts", seconds } });
    return { ok: true, message: "Saved.", data: { id } };
  });
}

/**
 * Saves an uploaded recording (sms.send): MP3 or WAV, checked by its own bytes, at most 1 MB and two minutes,
 * encrypted with the business's own key before it is stored. Audited. The browser turns any format it can play into
 * phone-quality WAV first (owner, 22 Dec 2026: "If they upload MP3, you should convert it to wave so that it reduces
 * the size"); a plain WAV that arrives as it is gets the same conversion here, so it is stored at 8 KB a second. An MP3
 * the browser couldn't convert is still taken as it is (the server can't decode MP3).
 */
export function uploadVoiceFile(actor: Actor, meta: Meta, input: { name: unknown; bytes: Uint8Array }): Promise<Result<{ id: string }>> {
  const name = ClipName.safeParse(input.name);
  if (!name.success) return Promise.resolve(fail(name.error.issues[0].message, "name"));
  if (!input.bytes?.length) return Promise.resolve(fail("Choose a recording.", "file"));
  if (input.bytes.length > VOICE_MAX_BYTES) return Promise.resolve(fail("That recording is too long to store. Keep it under two minutes.", "file"));
  const first = audioInfo(input.bytes);
  if (!first) return Promise.resolve(fail("We couldn’t read that recording. Try an MP3 or WAV file.", "file"));
  // Every file is rebuilt from its audio alone (S-421): a plain PCM WAV becomes phone-quality WAV, a phone WAV gets a
  // fresh header, an MP3 keeps only its frames. Tags, extra chunks and anything hidden after the audio are dropped,
  // so a file that skipped the browser's conversion still can't store anything but sound.
  const bytes = rebuiltAudio(input.bytes, first.mime);
  const info = bytes && audioInfo(bytes);
  if (!info) return Promise.resolve(fail("We couldn’t read that recording. Try an MP3 or WAV file.", "file"));
  if (info.seconds > VOICE_MAX_SECONDS) return Promise.resolve(fail("That recording plays for over two minutes. Shorten it.", "file"));
  if (!recordingsKeyReady()) return Promise.resolve(fail("Recordings can’t be stored yet. Nothing was saved; ask platform support."));
  return asBusiness(actor, "sms.send", async (q, tenantId) => {
    if (!await underClipLimit(q, tenantId)) return fail(`You have ${VOICE_CLIPS_MAX} saved voice messages. Delete one first.`);
    const id = (await q.query<{ id: string }>("select gen_random_uuid()::text id")).rows[0].id;
    await q.query(`insert into messaging.voice_clips(id, tenant_id, name, kind, mime, bytes, audio_enc, seconds, created_by)
      values ($1,$2,$3,'file',$4,$5,$6,$7,app.current_user_id())`, [id, tenantId, name.data, info.mime, bytes.length, Buffer.from(encryptVoiceClip(bytes, tenantId, id)), info.seconds]);
    await audit(q, { action: "sms.voice_saved", targetType: "voice_clip", targetId: id, ...meta4(meta), metadata: { kind: "file", seconds: info.seconds, bytes: bytes.length, uploadedBytes: input.bytes.length, mime: info.mime } });
    return { ok: true, message: "Recording saved.", data: { id } };
  });
}

/** Deletes a saved voice message (sms.send). Sends that used it keep their record; it can't be used again. Audited. */
export function deleteVoiceClip(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  const p = z.object({ id: z.string().uuid() }).strict().safeParse(input);
  if (!p.success) return Promise.resolve(fail("We couldn’t find that voice message."));
  return asBusiness(actor, "sms.send", async (q, tenantId) => {
    const r = await q.query("update messaging.voice_clips set deleted_at = now() where id = $1 and tenant_id = $2 and deleted_at is null", [p.data.id, tenantId]);
    if (!r.rowCount) return fail("We couldn’t find that voice message.");
    await audit(q, { action: "sms.voice_deleted", targetType: "voice_clip", targetId: p.data.id, ...meta4(meta) });
    return { ok: true, message: "Deleted.", data: undefined };
  });
}

// ---------- Prices ----------

/** A voice price: per 30 seconds for numbers starting with a calling code. */
export type VoicePrice = { prefix: string; label: string; priceUcrPer30s: number };

/** The voice prices the business pays (sms.send). */
export function myVoicePrices(actor: Actor): Promise<VoicePrice[]> {
  return asBusiness(actor, "sms.send", async (q) => (await q.query("select prefix, label, price_ucr_per_30s::text p from messaging.my_voice_prices()")).rows
    .map((r) => ({ prefix: r.prefix, label: r.label, priceUcrPer30s: Number(r.p) })));
}

/** Every voice price, for the console (platform.sms.manage). */
export function voicePrices(actor: Actor): Promise<VoicePrice[]> {
  return asPlatform(actor, async (q) => (await q.query("select prefix, label, price_ucr_per_30s::text p from messaging.voice_prices order by prefix")).rows
    .map((r) => ({ prefix: r.prefix, label: r.label, priceUcrPer30s: Number(r.p) })));
}

const PriceIn = z.object({
  prefix: z.string().trim().regex(/^[1-9][0-9]{0,5}$/, "Use the calling code, digits only (234 for Nigeria)."),
  label: z.string().trim().min(1, "Name it (for example Nigeria).").max(60),
  credits: z.coerce.number().positive("Use a price above 0.").max(1000, "That’s over 1,000 credits per 30 seconds. Check it."),
}).strict();

/** Sets the price per 30 seconds for numbers starting with a calling code (platform.sms.manage). Audited with old and new. */
export function saveVoicePrice(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  const p = PriceIn.safeParse(input);
  if (!p.success) return Promise.resolve(fail(p.error.issues[0].message, String(p.error.issues[0].path[0] ?? "")));
  const ucr = Math.round(p.data.credits * UCR);
  return asPlatform(actor, async (q) => {
    const old = (await q.query<{ p: string }>("select price_ucr_per_30s::text p from messaging.voice_prices where prefix = $1", [p.data.prefix])).rows[0]?.p ?? null;
    await q.query(`insert into messaging.voice_prices(prefix, label, price_ucr_per_30s, updated_by) values ($1,$2,$3,app.current_user_id())
      on conflict (prefix) do update set label = excluded.label, price_ucr_per_30s = excluded.price_ucr_per_30s, updated_by = excluded.updated_by, updated_at = now()`,
      [p.data.prefix, p.data.label, ucr]);
    await audit(q, { action: "sms.voice_price_set", targetType: "voice_price", targetId: p.data.prefix, ...meta4(meta), metadata: { from: old === null ? null : Number(old), to: ucr } });
    return { ok: true, message: "Price saved. New voice sends use it.", data: undefined };
  });
}

/** Removes a voice price (platform.sms.manage): numbers it covered can't be sent to by voice until priced again. Audited. */
export function deleteVoicePrice(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  const p = z.object({ prefix: z.string().regex(/^[1-9][0-9]{0,5}$/) }).strict().safeParse(input);
  if (!p.success) return Promise.resolve(fail("We couldn’t find that price."));
  return asPlatform(actor, async (q) => {
    const r = await q.query("delete from messaging.voice_prices where prefix = $1", [p.data.prefix]);
    if (!r.rowCount) return fail("We couldn’t find that price.");
    await audit(q, { action: "sms.voice_price_removed", targetType: "voice_price", targetId: p.data.prefix, ...meta4(meta) });
    return { ok: true, message: "Price removed.", data: undefined };
  });
}

// ---------- Sends ----------

/** Call counts by how they went. */
export type VoiceCounts = { waiting: number; calling: number; answered: number; no_answer: number; busy: number; failed: number; opted_out: number };
/** A voice send in a list. */
export type VoiceSend = { id: string; name: string; clipId: string; clipName: string; status: "draft" | "running" | "done" | "stopped"; recipients: number;
  chargedCredits: number; createdAt: Date; startedAt: Date | null; finishedAt: Date | null; resendOf: string | null; counts: VoiceCounts };

const ZERO: VoiceCounts = { waiting: 0, calling: 0, answered: 0, no_answer: 0, busy: 0, failed: 0, opted_out: 0 };

async function readSends(q: Queryable, tenantId: string, id?: string): Promise<VoiceSend[]> {
  const rows = (await q.query(`select k.id::text, k.name, k.clip_id::text, c.name clip_name, k.status, k.recipients, k.charged_credits, k.created_at, k.started_at, k.finished_at, k.resend_of::text,
      (select jsonb_object_agg(s, n) from (select v.status s, count(*) n from messaging.voice_calls v where v.campaign_id = k.id group by v.status) x) counts
      from messaging.voice_campaigns k join messaging.voice_clips c on c.id = k.clip_id
     where k.tenant_id = $1 and ($2::uuid is null or k.id = $2) order by k.created_at desc limit 100`, [tenantId, id ?? null])).rows;
  return rows.map((r) => ({ id: r.id, name: r.name, clipId: r.clip_id, clipName: r.clip_name, status: r.status, recipients: r.recipients, chargedCredits: r.charged_credits,
    createdAt: r.created_at, startedAt: r.started_at, finishedAt: r.finished_at, resendOf: r.resend_of, counts: { ...ZERO, ...(r.counts ?? {}) } }));
}

/** The voice sends the person can see, newest first (sms.send). */
export function myVoiceSends(actor: Actor): Promise<VoiceSend[]> {
  return asBusiness(actor, "sms.send", (q, tenantId) => readSends(q, tenantId));
}

/** One call in a send's detail. Numbers belong to the business. */
export type VoiceCallRow = { id: string; to: string; status: keyof VoiceCounts; seconds: number | null; endedAt: Date | null };

/** One send with its first 200 calls (failed and unanswered first), or null (sms.send). */
export function getVoiceSend(actor: Actor, id: string): Promise<(VoiceSend & { calls: VoiceCallRow[] }) | null> {
  if (!z.string().uuid().safeParse(id).success) return Promise.resolve(null);
  return asBusiness(actor, "sms.send", async (q, tenantId) => {
    const s = (await readSends(q, tenantId, id))[0];
    if (!s) return null;
    const calls = (await q.query(`select id::text, msisdn::text, status, seconds, ended_at from messaging.voice_calls where campaign_id = $1
      order by (status in ('failed','busy','no_answer')) desc, id limit 200`, [id])).rows.map((r) => ({ id: r.id, to: r.msisdn, status: r.status, seconds: r.seconds, endedAt: r.ended_at }));
    return { ...s, calls };
  });
}

const NewSend = z.object({
  name: z.string().trim().min(1, "Name the send.").max(80, "Keep the name to 80 characters."),
  clipId: z.string().uuid({ message: "Choose a voice message." }),
  numbers: z.array(z.string().max(40)).min(1, "Add at least one number.").max(VOICE_MAX_NUMBERS, `Add up to ${VOICE_MAX_NUMBERS.toLocaleString("en-GB")} numbers at a time.`),
  consent: z.literal(true, { message: "Confirm these people agreed to hear from you." }),
}).strict();

/**
 * Makes a draft voice send with its numbers (sms.send): numbers cleaned and repeats dropped, anyone on the shared
 * opt-out list left out, consent confirmed. Nothing is charged until Start. Audited.
 */
export function createVoiceSend(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ id: string; added: number; invalid: number; optedOut: number }>> {
  const p = NewSend.safeParse(input);
  if (!p.success) return Promise.resolve(fail(p.error.issues[0].message, String(p.error.issues[0].path[0] ?? "")));
  return asBusiness(actor, "sms.send", async (q, tenantId) => {
    const busy = await draftRefusal(q, tenantId);
    if (busy) return fail(busy);
    const clip = (await q.query("select 1 from messaging.voice_clips where id = $1 and tenant_id = $2 and deleted_at is null", [p.data.clipId, tenantId])).rowCount;
    if (!clip) return fail("Choose a voice message from your list.", "clipId");
    const clean = new Set<string>();
    let invalid = 0;
    for (const raw of p.data.numbers) { const n = normaliseMsisdn(raw); if (n) clean.add(n); else invalid++; }
    const list = [...clean];
    const out = await optedOutPeople(q, list.map((phone) => ({ phone: `+${phone}` })));
    const keep = list.filter((_, i) => !out.has(i));
    if (!keep.length) return fail("None of those numbers can be called (not valid, or the person opted out).", "numbers");
    const id = (await q.query<{ id: string }>(`insert into messaging.voice_campaigns(tenant_id, name, clip_id, recipients, created_by)
      values ($1,$2,$3,$4,app.current_user_id()) returning id::text`, [tenantId, p.data.name, p.data.clipId, keep.length])).rows[0].id;
    await q.query("insert into messaging.voice_calls(campaign_id, tenant_id, msisdn) select $1, $2, m::bigint from unnest($3::text[]) m", [id, tenantId, keep]);
    await audit(q, { action: "sms.voice_send_made", targetType: "voice_send", targetId: id, ...meta4(meta), metadata: { numbers: keep.length, invalid, optedOut: out.size, consentConfirmed: true } });
    return { ok: true, message: `${keep.length.toLocaleString("en-GB")} numbers ready. Check the cost, then start.`, data: { id, added: keep.length, invalid, optedOut: out.size } };
  });
}

/** What a draft will cost before Start: per calling code, the blocks of 30 seconds, the total and the balance after. */
export type VoiceCost = { blocks: number; lines: { label: string; numbers: number; creditsPerCall: number }[]; unpriced: number; totalCredits: number; balance: number };

/** The cost of a draft voice send (sms.send), priced the way start_voice_campaign charges it. */
export function voiceSendCost(actor: Actor, id: string): Promise<VoiceCost | null> {
  if (!z.string().uuid().safeParse(id).success) return Promise.resolve(null);
  return asBusiness(actor, "sms.send", async (q, tenantId) => {
    const k = (await q.query<{ seconds: number }>(`select c.seconds from messaging.voice_campaigns k join messaging.voice_clips c on c.id = k.clip_id
      where k.id = $1 and k.tenant_id = $2`, [id, tenantId])).rows[0];
    if (!k) return null;
    const blocks = Math.ceil(k.seconds / 30);
    const rows = (await q.query<{ label: string | null; price: string | null; n: string }>(`select p.label, p.price::text, count(*)::text n from messaging.voice_calls v
      left join lateral (select label, price_ucr_per_30s price from messaging.my_voice_prices() mp where v.msisdn::text like mp.prefix || '%' order by length(mp.prefix) desc limit 1) p on true
      where v.campaign_id = $1 group by 1, 2 order by 3 desc`, [id])).rows;
    const priced = rows.filter((r) => r.price !== null);
    const totalUcr = priced.reduce((s, r) => s + Number(r.price) * blocks * Number(r.n), 0);
    return { blocks, unpriced: rows.filter((r) => r.price === null).reduce((s, r) => s + Number(r.n), 0), totalCredits: Math.ceil(totalUcr / UCR), balance: await balance(q, tenantId),
      lines: priced.map((r) => ({ label: r.label!, numbers: Number(r.n), creditsPerCall: (Number(r.price) * blocks) / UCR })) };
  });
}

const DB_REFUSAL: [RegExp, string][] = [
  [/not found/, "We couldn’t find that send. Open your list again."],
  [/already started/, "This send has already started."],
  [/no numbers/, "Add numbers first."],
  [/deleted/, "Its voice message was deleted. Make a new send with another message."],
  [/unpriced/, "Some numbers are in countries we don’t call yet. Remove them, or ask support to add the country."],
  [/not enough credits/, "Your balance doesn’t cover this send. Top up, then start it."],
  [/voice sending is off/, "Voice sending is switched off for your business. Contact us to turn it back on."],
];

/**
 * Starts a draft (sms.send): checks a voice provider can take calls, the person's SMS allowance covers it (owner
 * always), then charges and starts it in one database step (messaging.start_voice_campaign). Calls go out from the next
 * run of the scheduled job, between 08:00 and 20:00 Lagos time. Audited.
 */
export function startVoiceSend(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ credits: number }>> {
  const p = z.object({ id: z.string().uuid() }).strict().safeParse(input);
  if (!p.success) return Promise.resolve(fail("We couldn’t find that send. Open your list again."));
  return asBusiness(actor, "sms.send", async (q, tenantId) => {
    if (!await voiceOn(q)) return fail(new VoiceUnavailable().message);
    // The business's switches and its standing (S-297): the database checks the switches again when it charges.
    const off = await featureRefusal(q, tenantId, "web") ?? await featureRefusal(q, tenantId, "voice");
    if (off) return fail(off);
    try { await assertWritable(q, tenantId, actor.role === "owner" ? "owner" : "team"); }
    catch (e) { if (e instanceof ReadOnlyAccount) return fail(e.message); throw e; }
    const cost = await voiceSendCostIn(q, p.data.id);
    if (cost === null) return fail("We couldn’t find that send. Open your list again.");
    const refusal = await allowanceRefusal(q, tenantId, actor, cost * UCR);
    if (refusal) return fail(refusal.replace("This campaign", "This voice send"));
    await q.query("savepoint voice_start");
    let credits: number;
    try { credits = (await q.query<{ c: number }>("select messaging.start_voice_campaign($1) c", [p.data.id])).rows[0].c; }
    catch (e) {
      await q.query("rollback to savepoint voice_start");
      const msg = String((e as Error).message);
      const hit = DB_REFUSAL.find(([re]) => re.test(msg));
      if (hit) return fail(hit[1]);
      throw e;
    }
    await audit(q, { action: "sms.voice_send_started", targetType: "voice_send", targetId: p.data.id, ...meta4(meta), metadata: { credits } });
    return { ok: true, message: `Started. ${credits.toLocaleString("en-GB")} credits charged; calls go out between 08:00 and 20:00.`, data: { credits } };
  });
}

/** The cost in whole credits the database will charge, read in the caller's transaction (null when not visible). */
async function voiceSendCostIn(q: Queryable, id: string): Promise<number | null> {
  const r = (await q.query<{ ucr: string | null; ok: boolean }>(`select (select ceil(c.seconds / 30.0) from messaging.voice_clips c where c.id = k.clip_id)
      * (select coalesce(sum(p.price), 0) from messaging.voice_calls v left join lateral (select price_ucr_per_30s price from messaging.my_voice_prices() mp
         where v.msisdn::text like mp.prefix || '%' order by length(mp.prefix) desc limit 1) p on true where v.campaign_id = k.id) ucr, true ok
      from messaging.voice_campaigns k where k.id = $1`, [id])).rows[0];
  return r ? Math.ceil(Number(r.ucr ?? 0) / UCR) : null;
}

/** Stops a draft or running send (sms.send): calls not yet placed won't go out. No refund (owner's rule). Audited. */
export function stopVoiceSend(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  const p = z.object({ id: z.string().uuid() }).strict().safeParse(input);
  if (!p.success) return Promise.resolve(fail("We couldn’t find that send."));
  return asBusiness(actor, "sms.send", async (q, tenantId) => {
    const r = await q.query("update messaging.voice_campaigns set status = 'stopped' where id = $1 and tenant_id = $2 and status in ('draft','running')", [p.data.id, tenantId]);
    if (!r.rowCount) return fail("That send has already finished or stopped.");
    await audit(q, { action: "sms.voice_send_stopped", targetType: "voice_send", targetId: p.data.id, ...meta4(meta) });
    return { ok: true, message: "Stopped. Calls already placed finish; no more go out.", data: undefined };
  });
}

/**
 * "Resend": a new draft of the same message to the numbers that didn't answer, were busy or failed (sms.send),
 * checked against the opt-out list again. Charged only when it is started. Audited.
 */
export function resendVoice(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ id: string; numbers: number }>> {
  const p = z.object({ id: z.string().uuid() }).strict().safeParse(input);
  if (!p.success) return Promise.resolve(fail("We couldn’t find that send."));
  return asBusiness(actor, "sms.send", async (q, tenantId) => {
    const k = (await q.query<{ name: string; clip_id: string; status: string; deleted: boolean }>(`select k.name, k.clip_id::text, k.status, c.deleted_at is not null deleted
      from messaging.voice_campaigns k join messaging.voice_clips c on c.id = k.clip_id where k.id = $1 and k.tenant_id = $2`, [p.data.id, tenantId])).rows[0];
    if (!k) return fail("We couldn’t find that send.");
    if (k.status === "draft" || k.status === "running") return fail("Wait for this send to finish, then send again to those who didn’t answer.");
    if (k.deleted) return fail("Its voice message was deleted. Make a new send with another message.");
    const busy = await draftRefusal(q, tenantId);
    if (busy) return fail(busy);
    const nums = (await q.query<{ m: string }>("select msisdn::text m from messaging.voice_calls where campaign_id = $1 and status in ('no_answer','busy','failed')", [p.data.id])).rows.map((r) => r.m);
    const out = await optedOutPeople(q, nums.map((phone) => ({ phone: `+${phone}` })));
    const keep = nums.filter((_, i) => !out.has(i));
    if (!keep.length) return fail("Everyone answered (or opted out). There’s nobody to send again to.");
    const id = (await q.query<{ id: string }>(`insert into messaging.voice_campaigns(tenant_id, name, clip_id, recipients, resend_of, created_by)
      values ($1,$2,$3,$4,$5,app.current_user_id()) returning id::text`, [tenantId, `${k.name} (again)`.slice(0, 80), k.clip_id, keep.length, p.data.id])).rows[0].id;
    await q.query("insert into messaging.voice_calls(campaign_id, tenant_id, msisdn) select $1, $2, m::bigint from unnest($3::text[]) m", [id, tenantId, keep]);
    await audit(q, { action: "sms.voice_send_made", targetType: "voice_send", targetId: id, ...meta4(meta), metadata: { numbers: keep.length, resendOf: p.data.id, consentConfirmed: true } });
    return { ok: true, message: `${keep.length.toLocaleString("en-GB")} numbers ready to call again. Check the cost, then start.`, data: { id, numbers: keep.length } };
  });
}

// ---------- The scheduled job ----------

/** Whether `now` is inside promotional hours, 08:00 to 20:00 Lagos time (UTC+1). Exported for tests. */
export const inVoiceHours = (now: Date) => { const h = (now.getUTCHours() + 1) % 24; return h >= 8 && h < 20; };

/**
 * Rings the next calls and records how earlier ones went (every few minutes). Outcomes are always checked; new calls
 * go out only in promotional hours. Each batch is claimed in a short transaction, checked against the opt-out list
 * again, then placed one by one with no transaction held over the provider call. A call whose provider can't take it
 * goes back to waiting for the next run; a send stays running until every call has an outcome.
 */
export async function runVoiceCalls(now = new Date()): Promise<{ placed: number; optedOut: number; ended: number; retry: number }> {
  const sys = <T>(fn: (q: Queryable) => Promise<T>) => withPlatform({ userId: SYSTEM_USER_ID }, fn);
  let placed = 0, optedOut = 0, ended = 0, retry = 0;
  // Outcomes first, so a send can finish even outside calling hours.
  const toCheck = await sys(async (q) => (await q.query<{ id: string; tenant_id: string; via: string; provider_ref: string }>(
    "select id::text, tenant_id::text, via, provider_ref from messaging.voice_calls_to_check(200)")).rows);
  for (const c of toCheck) {
    const st = await withSystem(c.tenant_id, (q) => voiceCallStatus(q, c.via, c.provider_ref));
    if (st.outcome === "queued") continue;
    await sys((q) => q.query("select messaging.set_voice_call($1, $2, null, null, $3)", [c.id, st.outcome, st.seconds]));
    ended++;
  }
  if (!inVoiceHours(now)) return { placed, optedOut, ended, retry };
  const batch = await sys(async (q) => (await q.query<{ id: string; campaign_id: string; tenant_id: string; msisdn: string }>(
    "select id::text, campaign_id::text, tenant_id::text, msisdn::text from messaging.claim_voice_calls($1)", [CALLS_PER_RUN])).rows);
  if (!batch.length) return { placed, optedOut, ended, retry };
  const stop = await sys(async (q) => optedOutPeople(q, batch.map((b) => ({ phone: `+${b.msisdn}` }))));
  const audio = new Map<string, VoiceAudio | null>();
  for (const [i, b] of batch.entries()) {
    if (stop.has(i)) { await sys((q) => q.query("select messaging.set_voice_call($1, 'opted_out', null, null, null)", [b.id])); optedOut++; continue; }
    if (!audio.has(b.campaign_id)) audio.set(b.campaign_id, await withSystem(b.tenant_id, (q) => clipAudio(q, b.tenant_id, b.campaign_id)));
    const a = audio.get(b.campaign_id);
    if (!a) { await sys((q) => q.query("select messaging.set_voice_call($1, 'failed', null, null, null)", [b.id])); ended++; continue; }
    try {
      const r = await withSystem(b.tenant_id, (q) => placeVoiceCall(q, { to: b.msisdn, callerId: null, audio: a, ref: `vc-${b.id}` }));
      await sys((q) => q.query("select messaging.set_voice_call($1, 'calling', $2, $3, null)", [b.id, r.via, r.providerRef]));
      placed++;
    } catch (e) {
      if (!(e instanceof VoiceUnavailable)) throw e;
      // No provider took it: back to waiting for the next run (the same ref, so a provider that did take it rings once).
      await sys((q) => q.query("select messaging.set_voice_call($1, 'waiting', null, null, null)", [b.id]));
      retry++;
    }
  }
  return { placed, optedOut, ended, retry };
}

/** What a send's calls play, opened in the business's own context (a recording is decrypted only here). */
async function clipAudio(q: Queryable, tenantId: string, campaignId: string): Promise<VoiceAudio | null> {
  const c = (await q.query<{ id: string; kind: "tts" | "file"; tts_text: string | null; language: string; voice: "female" | "male"; mime: "audio/mpeg" | "audio/wav" | null; audio_enc: Buffer | null }>(
    `select c.id::text, c.kind, c.tts_text, c.language, c.voice, c.mime, c.audio_enc from messaging.voice_campaigns k join messaging.voice_clips c on c.id = k.clip_id where k.id = $1`, [campaignId])).rows[0];
  if (!c) return null;
  if (c.kind === "tts") return { kind: "tts", text: c.tts_text!, language: c.language, voice: c.voice };
  try { return { kind: "file", mime: c.mime!, bytes: decryptVoiceClip(new Uint8Array(c.audio_enc!), tenantId, c.id) }; } catch { return null; }
}

/** Voice traffic for the console (platform.sms.manage): the latest sends of every business, counts only, never numbers. */
export function voiceTraffic(actor: Actor): Promise<{ tenantId: string; sends: number; calls: number; answered: number; credits: number }[]> {
  return asPlatform(actor, async (q) => (await q.query("select * from messaging.voice_traffic()")).rows
    .map((r) => ({ tenantId: r.tenant_id, sends: Number(r.sends), calls: Number(r.calls), answered: Number(r.answered), credits: Number(r.credits) })));
}
