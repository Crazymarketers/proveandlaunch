/**
 * Phone-quality WAV for voice SMS (owner, 22 Dec 2026: upload your own recording in any audio format; an MP3 is turned
 * into WAV so it takes less space). A call carries 8,000 samples a second in one channel (G.711), so a recording is
 * stored as exactly that: 8 kHz, mono, 8-bit mu-law WAV, 8 KB a second. That is half a typical 128 kbit/s MP3 and a
 * twelfth of a CD-quality WAV, and it is what phone networks play without converting again.
 *
 * Browser-safe and free of imports on purpose: the browser turns any format it can play (MP3, M4A/AAC, OGG, FLAC,
 * WebM, WAV) into samples and calls [phoneWav]; the server calls [pcmWavToPhone] for a plain WAV that arrives as it is.
 * Both write the same file, so what is stored never depends on which side converted it.
 */

/** Samples a second on a phone call (G.711). */
export const PHONE_RATE = 8000;

/** Encodes one sample (-1 to 1) as G.711 mu-law, the standard phone encoding (ITU-T G.711, with the usual bias). */
export function muLaw(sample: number): number {
  const BIAS = 0x84, CLIP = 32635;
  let s = Math.round(Math.max(-1, Math.min(1, Number.isFinite(sample) ? sample : 0)) * 32767);
  const sign = s < 0 ? 0x80 : 0;
  if (s < 0) s = -s;
  if (s > CLIP) s = CLIP;
  s += BIAS;
  let exponent = 7;
  for (let mask = 0x4000; (s & mask) === 0 && exponent > 0; mask >>= 1) exponent--;
  const mantissa = (s >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

/**
 * A mu-law WAV file from mono samples already at 8 kHz. Non-PCM WAVs carry an 18-byte fmt chunk and a fact chunk
 * with the sample count (the WAVE spec), which players and phone partners expect.
 */
export function phoneWav(samples: Float32Array): Uint8Array {
  const codes = new Uint8Array(samples.length);
  for (let i = 0; i < samples.length; i++) codes[i] = muLaw(samples[i]);
  return muLawWav(codes);
}

/**
 * The phone WAV file around mu-law bytes that are already encoded. Used to rebuild an uploaded mu-law WAV from its
 * audio alone, so extra chunks or bytes hidden after the audio are never stored (S-421).
 */
export function muLawWav(codes: Uint8Array): Uint8Array {
  const n = codes.length;
  const out = new Uint8Array(58 + n + (n & 1));
  const v = new DataView(out.buffer);
  const tag = (at: number, s: string) => { for (let i = 0; i < 4; i++) out[at + i] = s.charCodeAt(i); };
  tag(0, "RIFF"); v.setUint32(4, out.length - 8, true); tag(8, "WAVE");
  tag(12, "fmt "); v.setUint32(16, 18, true);
  v.setUint16(20, 7, true);              // WAVE_FORMAT_MULAW
  v.setUint16(22, 1, true);              // mono
  v.setUint32(24, PHONE_RATE, true);
  v.setUint32(28, PHONE_RATE, true);     // bytes a second: one byte a sample
  v.setUint16(32, 1, true);              // block align
  v.setUint16(34, 8, true);              // bits a sample
  v.setUint16(36, 0, true);              // no extra format bytes
  tag(38, "fact"); v.setUint32(42, 4, true); v.setUint32(46, n, true);
  tag(50, "data"); v.setUint32(54, n, true);
  out.set(codes, 58);
  return out;
}

/** Mono samples at [from] Hz brought to 8 kHz: averaged over each output sample's span, which also filters what a phone can't carry. */
export function toPhoneRate(samples: Float32Array, from: number): Float32Array {
  if (from === PHONE_RATE) return samples;
  const ratio = from / PHONE_RATE;
  const out = new Float32Array(Math.floor(samples.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const start = Math.floor(i * ratio), end = Math.max(start + 1, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = start; j < end && j < samples.length; j++) sum += samples[j];
    out[i] = sum / (end - start);
  }
  return out;
}

/**
 * A plain PCM WAV (8 or 16 bits, one or two channels, 8 to 48 kHz) as phone-quality WAV, or null when it isn't one.
 * The header is read strictly (byte rate must add up, as in voice.ts audioInfo) and only the bytes really there are
 * read, so a file that lies about its size can't make this read past its end.
 */
export function pcmWavToPhone(b: Uint8Array): Uint8Array | null {
  if (b.length < 44) return null;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const ascii = (at: number) => String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);
  if (ascii(0) !== "RIFF" || ascii(8) !== "WAVE") return null;
  let at = 12, fmt: { ch: number; rate: number; bits: number } | null = null;
  while (at + 8 <= b.length) {
    const id = ascii(at), size = v.getUint32(at + 4, true);
    if (id === "fmt " && size >= 16 && at + 24 <= b.length) {
      const format = v.getUint16(at + 8, true), ch = v.getUint16(at + 10, true), rate = v.getUint32(at + 12, true);
      const byteRate = v.getUint32(at + 16, true), bits = v.getUint16(at + 22, true);
      if (format !== 1 || ch < 1 || ch > 2 || rate < 8000 || rate > 48000 || ![8, 16].includes(bits) || byteRate !== (rate * ch * bits) / 8) return null;
      fmt = { ch, rate, bits };
    } else if (id === "data") {
      if (!fmt) return null;
      const bytes = Math.min(size, b.length - at - 8), frame = fmt.ch * (fmt.bits / 8), frames = Math.floor(bytes / frame);
      const mono = new Float32Array(frames);
      for (let i = 0; i < frames; i++) {
        let sum = 0;
        for (let c = 0; c < fmt.ch; c++) {
          const p = at + 8 + i * frame + c * (fmt.bits / 8);
          // 8-bit WAV is unsigned around 128; 16-bit is signed little-endian.
          sum += fmt.bits === 8 ? (b[p] - 128) / 128 : v.getInt16(p, true) / 32768;
        }
        mono[i] = sum / fmt.ch;
      }
      return phoneWav(toPhoneRate(mono, fmt.rate));
    }
    at += 8 + size + (size & 1);
  }
  return null;
}

/**
 * The audio bytes of a phone-quality mu-law WAV (8 kHz, mono, 8 bits), or null if [b] isn't one. Bounded by what is
 * really in the file, like pcmWavToPhone.
 */
export function muLawData(b: Uint8Array): Uint8Array | null {
  const ascii = (at: number) => String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b.length < 44 || ascii(0) !== "RIFF" || ascii(8) !== "WAVE") return null;
  let at = 12, ok = false;
  while (at + 8 <= b.length) {
    const id = ascii(at), size = v.getUint32(at + 4, true);
    if (id === "fmt " && size >= 16 && at + 24 <= b.length) {
      ok = v.getUint16(at + 8, true) === 7 && v.getUint16(at + 10, true) === 1 && v.getUint32(at + 12, true) === PHONE_RATE
        && v.getUint32(at + 16, true) === PHONE_RATE && v.getUint16(at + 22, true) === 8;
      if (!ok) return null;
    } else if (id === "data") {
      return ok ? b.slice(at + 8, at + 8 + Math.min(size, b.length - at - 8)) : null;
    }
    at += 8 + size + (size & 1);
  }
  return null;
}
