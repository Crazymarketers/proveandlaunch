/**
 * Which media files research accepts, and how we tell what a file really is.
 *
 * A file's name and the type the browser declares are never trusted: only its first bytes are read here. This is the
 * first of two checks. The media service checks again with a full decoder (ffprobe) in its locked-down sandbox,
 * after a virus scan, and refuses anything whose streams don't match (for example an "MP4" with no video track).
 *
 * Pure: no database, no network. Shared by the upload code, the screens (to show limits) and the tests.
 */

/** The three kinds of media a business can upload for research. */
export const MEDIA_KINDS = ["image", "video", "audio"] as const;
/** One kind of media. */
export type MediaKind = (typeof MEDIA_KINDS)[number];

/** Every type we accept, by kind. Anything else is refused. */
export const MEDIA_MIMES = {
  image: ["image/png", "image/jpeg", "image/webp", "image/gif", "image/heic", "image/heif", "image/avif"],
  video: ["video/mp4", "video/quicktime", "video/x-m4v", "video/webm"],
  audio: ["audio/mpeg", "audio/wav", "audio/mp4", "audio/aac", "audio/ogg", "audio/flac", "audio/webm"],
} as const satisfies Record<MediaKind, readonly string[]>;
/** One accepted media type. */
export type MediaMime = (typeof MEDIA_MIMES)[MediaKind][number];

/** The size (and, checked by the media service, length) limits per kind. */
export const MEDIA_LIMITS = {
  image: { maxBytes: 10 * 1024 * 1024, maxSeconds: null, label: "10 MB" },
  video: { maxBytes: 200 * 1024 * 1024, maxSeconds: 180, label: "200 MB and 3 minutes" },
  audio: { maxBytes: 50 * 1024 * 1024, maxSeconds: 300, label: "50 MB and 5 minutes" },
} as const satisfies Record<MediaKind, { maxBytes: number; maxSeconds: number | null; label: string }>;

/** Storage per business for research media (ad images included). Files are deleted 90 days after use. */
export const BUSINESS_MEDIA_QUOTA = 5 * 1024 ** 3;
/** Large files arrive in parts of this size (the last part may be smaller), well under the hosting request limit. */
export const PART_BYTES = 8 * 1024 * 1024;
/** Uploads one business may have in progress at once. */
export const MAX_OPEN_UPLOADS = 5;

/** How many parts a file of `bytes` arrives in. */
export const partsFor = (bytes: number) => Math.max(1, Math.ceil(bytes / PART_BYTES));

/** The friendly names of what a kind accepts, for messages and the upload screen. */
export const ACCEPTED_LABELS: Record<MediaKind, string> = {
  image: "PNG, JPEG, WebP, GIF, HEIC or AVIF",
  video: "MP4, MOV, M4V or WebM",
  audio: "MP3, WAV, M4A, AAC, OGG or FLAC",
};

/**
 * The file's type as claimed for `kind`: what sniffMedia found, except that a WebM claimed as sound is audio/webm.
 * WebM is one container for both, and a sound-only WebM is what most browsers record; the media service's ffprobe
 * then checks the streams.
 */
export function sniffAs(b: Uint8Array, kind: MediaKind): Sniffed {
  const s = sniffMedia(b);
  return s.ok && kind === "audio" && s.mime === "video/webm" ? { ok: true, kind: "audio", mime: "audio/webm" } : s;
}

/** The message for a file of the wrong kind or type. */
export const refusedFormatMessage = (kind: MediaKind) => `Upload a ${kind === "audio" ? "sound file" : kind}: ${ACCEPTED_LABELS[kind]}.`;

/** What sniffMedia found: an accepted kind and type, or a message safe to show the person. */
export type Sniffed = { ok: true; kind: MediaKind; mime: MediaMime } | { ok: false; message: string };

const ascii = (b: Uint8Array, from: number, len: number) => String.fromCharCode(...b.subarray(from, from + len));
const at = (b: Uint8Array, i: number, xs: (number | string)[]) => {
  const bytes = xs.flatMap((x) => (typeof x === "string" ? [...x].map((c) => c.charCodeAt(0)) : [x]));
  return b.length >= i + bytes.length && bytes.every((x, j) => b[i + j] === x);
};

// ISO base media (MP4 family): bytes 4..8 are "ftyp", 8..12 the major brand.
const FTYP: Record<string, { kind: MediaKind; mime: MediaMime }> = {
  heic: { kind: "image", mime: "image/heic" }, heix: { kind: "image", mime: "image/heic" }, hevc: { kind: "image", mime: "image/heic" }, heim: { kind: "image", mime: "image/heic" },
  mif1: { kind: "image", mime: "image/heif" }, msf1: { kind: "image", mime: "image/heif" }, heif: { kind: "image", mime: "image/heif" },
  avif: { kind: "image", mime: "image/avif" }, avis: { kind: "image", mime: "image/avif" },
  isom: { kind: "video", mime: "video/mp4" }, iso2: { kind: "video", mime: "video/mp4" }, iso4: { kind: "video", mime: "video/mp4" }, iso5: { kind: "video", mime: "video/mp4" },
  iso6: { kind: "video", mime: "video/mp4" }, mp41: { kind: "video", mime: "video/mp4" }, mp42: { kind: "video", mime: "video/mp4" }, avc1: { kind: "video", mime: "video/mp4" },
  dash: { kind: "video", mime: "video/mp4" }, "qt  ": { kind: "video", mime: "video/quicktime" }, "M4V ": { kind: "video", mime: "video/x-m4v" }, M4VH: { kind: "video", mime: "video/x-m4v" },
  "M4A ": { kind: "audio", mime: "audio/mp4" }, "M4B ": { kind: "audio", mime: "audio/mp4" },
};

const NOT_YET = (what: string) => ({ ok: false as const, message: `${what} files aren’t accepted yet. Convert it to one we take: images ${ACCEPTED_LABELS.image}; video ${ACCEPTED_LABELS.video}; sound ${ACCEPTED_LABELS.audio}.` });
const UNKNOWN = { ok: false as const, message: `That isn’t a file type we accept. Use an image (${ACCEPTED_LABELS.image}), a video (${ACCEPTED_LABELS.video}) or a sound file (${ACCEPTED_LABELS.audio}).` };

/**
 * What a file really is, from its first bytes (pass at least the first 64). Accepted types come back with their kind;
 * known types we refuse (SVG can carry scripts; TIFF, BMP, AVI, MKV, WMV, FLV, 3GP, MPEG, PDF and Office files are
 * older or riskier to decode) come back with a message naming them, and anything else with a general message.
 */
export function sniffMedia(b: Uint8Array): Sniffed {
  if (at(b, 0, [0x89, "PNG", 0x0d, 0x0a, 0x1a, 0x0a])) return { ok: true, kind: "image", mime: "image/png" };
  if (at(b, 0, [0xff, 0xd8, 0xff])) return { ok: true, kind: "image", mime: "image/jpeg" };
  if (at(b, 0, ["GIF87a"]) || at(b, 0, ["GIF89a"])) return { ok: true, kind: "image", mime: "image/gif" };
  if (at(b, 0, ["RIFF"])) {
    if (at(b, 8, ["WEBP"])) return { ok: true, kind: "image", mime: "image/webp" };
    if (at(b, 8, ["WAVE"])) return { ok: true, kind: "audio", mime: "audio/wav" };
    if (at(b, 8, ["AVI "])) return NOT_YET("AVI");
    return UNKNOWN;
  }
  if (at(b, 4, ["ftyp"])) {
    const brand = ascii(b, 8, 4);
    if (brand.startsWith("3g")) return NOT_YET("3GP");
    const hit = FTYP[brand];
    return hit ? { ok: true, ...hit } : UNKNOWN;
  }
  if (at(b, 0, [0x1a, 0x45, 0xdf, 0xa3])) {
    // EBML: WebM and Matroska share the container; the DocType near the start tells them apart.
    const head = ascii(b, 0, Math.min(b.length, 64));
    if (head.includes("webm")) return { ok: true, kind: "video", mime: "video/webm" };
    if (head.includes("matroska")) return NOT_YET("MKV");
    return UNKNOWN;
  }
  if (at(b, 0, ["ID3"])) return { ok: true, kind: "audio", mime: "audio/mpeg" };
  if (at(b, 0, ["OggS"])) return { ok: true, kind: "audio", mime: "audio/ogg" };
  if (at(b, 0, ["fLaC"])) return { ok: true, kind: "audio", mime: "audio/flac" };
  if (b.length >= 2 && b[0] === 0xff && (b[1] & 0xf6) === 0xf0) return { ok: true, kind: "audio", mime: "audio/aac" }; // ADTS, layer 0
  if (b.length >= 2 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0 && (b[1] & 0x06) !== 0) return { ok: true, kind: "audio", mime: "audio/mpeg" }; // MPEG audio frame
  // Known but refused for now.
  if (at(b, 0, ["II", 0x2a, 0]) || at(b, 0, ["MM", 0, 0x2a])) return NOT_YET("TIFF");
  if (at(b, 0, ["BM"])) return NOT_YET("BMP");
  if (at(b, 0, [0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11])) return NOT_YET("WMV");
  if (at(b, 0, ["FLV"])) return NOT_YET("FLV");
  if (at(b, 0, [0, 0, 1, 0xba]) || at(b, 0, [0, 0, 1, 0xb3])) return NOT_YET("MPEG");
  if (at(b, 0, ["%PDF-"])) return NOT_YET("PDF");
  if (at(b, 0, ["PK", 3, 4])) return NOT_YET("Word, PowerPoint and other zip");
  const text = ascii(b, 0, Math.min(b.length, 256)).replace(/^﻿/, "").trimStart().toLowerCase();
  if (text.startsWith("<svg") || (text.startsWith("<?xml") && text.includes("<svg"))) return NOT_YET("SVG");
  return UNKNOWN;
}
