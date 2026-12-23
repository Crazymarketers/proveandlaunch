import { describe, it, expect } from "vitest";
import { sniffMedia, sniffAs, MEDIA_LIMITS, PART_BYTES, partsFor, BUSINESS_MEDIA_QUOTA, refusedFormatMessage } from "@/products/prove/research/media/formats";

/** Builds a file that starts with the given bytes (numbers or ASCII), padded to `size`. */
const file = (head: (number | string)[], size = 64) => {
  const bytes: number[] = [];
  for (const h of head) { if (typeof h === "string") bytes.push(...[...h].map((c) => c.charCodeAt(0))); else bytes.push(h); }
  const b = new Uint8Array(Math.max(size, bytes.length));
  b.set(bytes);
  return b;
};
const ftyp = (brand: string) => file([0, 0, 0, 0x20, "ftyp", brand, 0, 0, 0, 0]);

describe("sniffMedia: what a file really is, from its bytes", () => {
  it.each([
    ["png", file([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), "image", "image/png"],
    ["jpeg", file([0xff, 0xd8, 0xff, 0xe0]), "image", "image/jpeg"],
    ["webp", file(["RIFF", 1, 0, 0, 0, "WEBP"]), "image", "image/webp"],
    ["gif87a", file(["GIF87a"]), "image", "image/gif"],
    ["gif89a", file(["GIF89a"]), "image", "image/gif"],
    ["heic", ftyp("heic"), "image", "image/heic"],
    ["heif (mif1)", ftyp("mif1"), "image", "image/heif"],
    ["avif", ftyp("avif"), "image", "image/avif"],
    ["mp4 (isom)", ftyp("isom"), "video", "video/mp4"],
    ["mp4 (mp42)", ftyp("mp42"), "video", "video/mp4"],
    ["mov", ftyp("qt  "), "video", "video/quicktime"],
    ["m4v", ftyp("M4V "), "video", "video/x-m4v"],
    ["webm", file([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84, "webm"]), "video", "video/webm"],
    ["mp3 (ID3)", file(["ID3", 4, 0]), "audio", "audio/mpeg"],
    ["mp3 (frame sync)", file([0xff, 0xfb, 0x90, 0x64]), "audio", "audio/mpeg"],
    ["wav", file(["RIFF", 1, 0, 0, 0, "WAVE"]), "audio", "audio/wav"],
    ["m4a", ftyp("M4A "), "audio", "audio/mp4"],
    ["aac (ADTS)", file([0xff, 0xf1, 0x50, 0x80]), "audio", "audio/aac"],
    ["ogg", file(["OggS", 0]), "audio", "audio/ogg"],
    ["flac", file(["fLaC"]), "audio", "audio/flac"],
  ])("%s", (_, bytes, kind, mime) => {
    expect(sniffMedia(bytes)).toEqual({ ok: true, kind, mime });
  });

  it.each([
    ["svg", file(["<svg xmlns='http://www.w3.org/2000/svg'>"]), /SVG/],
    ["svg behind an xml prolog", file(["<?xml version='1.0'?><svg>"]), /SVG/],
    ["tiff (little endian)", file(["II", 0x2a, 0]), /TIFF/],
    ["tiff (big endian)", file(["MM", 0, 0x2a]), /TIFF/],
    ["bmp", file(["BM", 0, 0]), /BMP/],
    ["avi", file(["RIFF", 1, 0, 0, 0, "AVI "]), /AVI/],
    ["mkv", file([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x88, "matroska"]), /MKV/],
    ["wmv (asf)", file([0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11]), /WMV/],
    ["flv", file(["FLV", 1]), /FLV/],
    ["3gp", ftyp("3gp5"), /3GP/],
    ["mpeg program stream", file([0, 0, 1, 0xba]), /MPEG/],
    ["pdf", file(["%PDF-1.7"]), /PDF/],
    ["zip (docx, pptx)", file(["PK", 3, 4]), /Word|PowerPoint|zip/i],
    ["html", file(["<!doctype html><script>alert(1)</script>"]), /isn.t a file type we accept/],
    ["empty", new Uint8Array(), /isn.t a file type we accept/],
    ["unknown ftyp brand", ftyp("zzzz"), /isn.t a file type we accept/],
  ])("refuses %s with a clear message", (_, bytes, msg) => {
    const r = sniffMedia(bytes);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toMatch(msg);
  });

  it("never trusts a declared name or type: only bytes are read", () => {
    expect(sniffMedia.length).toBe(1);
  });
});

describe("limits", () => {
  it("are the ones in the design", () => {
    expect(MEDIA_LIMITS.image).toMatchObject({ maxBytes: 10 * 1024 * 1024 });
    expect(MEDIA_LIMITS.video).toMatchObject({ maxBytes: 200 * 1024 * 1024, maxSeconds: 180 });
    expect(MEDIA_LIMITS.audio).toMatchObject({ maxBytes: 50 * 1024 * 1024, maxSeconds: 300 });
    expect(BUSINESS_MEDIA_QUOTA).toBe(5 * 1024 ** 3);
    expect(PART_BYTES).toBe(8 * 1024 * 1024);
  });
  it("partsFor splits a file into whole 8 MB parts plus the rest", () => {
    expect(partsFor(1)).toBe(1);
    expect(partsFor(PART_BYTES)).toBe(1);
    expect(partsFor(PART_BYTES + 1)).toBe(2);
    expect(partsFor(200 * 1024 * 1024)).toBe(25);
  });
  it("refusedFormatMessage lists what we accept", () => {
    expect(refusedFormatMessage("video")).toMatch(/MP4, MOV, M4V or WebM/);
  });
});

describe("sniffAs: a recording in WebM", () => {
  const webm = file([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84, "webm"]);
  it("is a sound file when claimed as sound (what browsers record), a video otherwise", () => {
    expect(sniffAs(webm, "audio")).toEqual({ ok: true, kind: "audio", mime: "audio/webm" });
    expect(sniffAs(webm, "video")).toEqual({ ok: true, kind: "video", mime: "video/webm" });
    expect(sniffAs(file(["OggS", 0]), "audio")).toEqual({ ok: true, kind: "audio", mime: "audio/ogg" });
  });
});
