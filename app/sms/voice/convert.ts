/**
 * Turns a recording the person picked into phone-quality WAV in their own browser (owner, 22 Dec 2026: "upload their
 * own recorded voice ... in any audio format ... If they upload MP3, you should convert it to wave so that it reduces
 * the size"). The browser decodes whatever it can play (MP3, M4A/AAC, OGG, Opus, FLAC, WebM, WAV), mixes it to one
 * channel at 8 kHz and writes 8-bit mu-law WAV (products/messaging/messaging/phone-audio.ts): 8 KB a second, half a typical MP3.
 * Decoding happens here, not on our servers, so a hostile file never reaches a decoder we run; the server still reads
 * the WAV it gets strictly before storing it.
 */
"use client";
import { PHONE_RATE, phoneWav } from "@/products/messaging/messaging/phone-audio";

/** The largest file the browser will try to read (a long WAV straight from a recorder can be big). */
export const MAX_ORIGINAL_BYTES = 20 * 1024 * 1024;

/** The longest recording converted: the server's own two-minute limit, checked before rendering so a long file can't fill the tab's memory. */
const MAX_SECONDS = 120;

/** The converted file and how long it plays, or why it couldn't be converted. */
export type Converted = { ok: true; file: File; seconds: number } | { ok: false; error: string };

/** Decodes [file] and returns it as phone-quality WAV, named after the original. */
export async function toPhoneWav(file: File): Promise<Converted> {
  if (file.size > MAX_ORIGINAL_BYTES) return { ok: false, error: "That file is over 20 MB. Shorten it or save it at a lower quality." };
  const Ctx = window.OfflineAudioContext;
  if (!Ctx || !window.AudioContext) return { ok: false, error: "This browser can’t convert recordings. Try Chrome, Edge, Firefox or Safari, or upload an MP3." };
  let decoded: AudioBuffer;
  const probe = new AudioContext();
  try {
    decoded = await probe.decodeAudioData(await file.arrayBuffer());
  } catch {
    return { ok: false, error: "We couldn’t read that recording. Try an MP3, WAV, M4A or OGG file." };
  } finally {
    void probe.close();
  }
  if (decoded.duration > MAX_SECONDS) return { ok: false, error: "That recording plays for over two minutes. Shorten it." };
  // One channel at 8 kHz: the browser's own resampler filters out what a phone line can't carry.
  const frames = Math.max(1, Math.ceil(decoded.duration * PHONE_RATE));
  const offline = new Ctx(1, frames, PHONE_RATE);
  const src = offline.createBufferSource();
  src.buffer = decoded;
  src.connect(offline.destination);
  src.start();
  const rendered = await offline.startRendering();
  const bytes = phoneWav(rendered.getChannelData(0));
  const name = (file.name.replace(/\.[^.]+$/, "") || "recording") + ".wav";
  return { ok: true, file: new File([bytes as BlobPart], name, { type: "audio/wav" }), seconds: Math.ceil(decoded.duration) };
}
