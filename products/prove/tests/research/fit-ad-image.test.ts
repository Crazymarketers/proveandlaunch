import { describe, it, expect } from "vitest";
import { AD_IMAGE_MAX_BYTES, fitToLimit, needsFitting, scaledSize } from "@/app/marketing/research/new/fit-ad-image";
import { MAX_IMAGE_BYTES } from "@/products/prove/research/ad-images";

/**
 * Ad images over 1.5 MB used to go to the server whole. Past the 2 MB request limit the server refused them before our
 * code ran, and the person only saw "The upload didn't go through". Now the browser shrinks a big image to fit first.
 */

const blob = (bytes: number, type = "image/webp") => ({ size: bytes, type });

describe("fitting an ad image under the limit in the browser", () => {
  it("uses the same 1.5 MB limit as the server", () => {
    expect(AD_IMAGE_MAX_BYTES).toBe(MAX_IMAGE_BYTES);
  });

  it("leaves a small PNG, JPEG or WebP alone and fits anything bigger or of another type", () => {
    expect(needsFitting(blob(500_000, "image/png"))).toBe(false);
    expect(needsFitting(blob(AD_IMAGE_MAX_BYTES, "image/jpeg"))).toBe(false);
    expect(needsFitting(blob(AD_IMAGE_MAX_BYTES + 1, "image/png"))).toBe(true);
    expect(needsFitting(blob(3_400_000, "image/png"))).toBe(true);
    expect(needsFitting(blob(200_000, "image/heic"))).toBe(true);
    expect(needsFitting(blob(200_000, "image/gif"))).toBe(true);
  });

  it("scales the long side down to the cap and keeps the shape", () => {
    expect(scaledSize(4000, 2000, 2048)).toEqual({ width: 2048, height: 1024 });
    expect(scaledSize(1080, 1350, 2048)).toEqual({ width: 1080, height: 1350 });
    expect(scaledSize(1000, 3000, 1600)).toEqual({ width: 533, height: 1600 });
  });

  it("tries lower quality, then smaller sizes, until the image fits", async () => {
    const tried: string[] = [];
    // A fake encoder: the size goes down with pixels and quality, as a real one does.
    const encode = async (w: number, h: number, q: number) => { tried.push(`${w}x${h}@${q}`); return blob(Math.round(w * h * q * 0.6)); };
    const out = await fitToLimit(3000, 3000, encode);
    expect(out!.size).toBeLessThanOrEqual(AD_IMAGE_MAX_BYTES);
    expect(tried[0]).toBe("2048x2048@0.9");
    expect(tried.length).toBeGreaterThan(1);
  });

  it("gives up (null) rather than sending something the server will refuse", async () => {
    const out = await fitToLimit(3000, 3000, async () => blob(AD_IMAGE_MAX_BYTES + 10));
    expect(out).toBeNull();
  });

  it("refuses an encoder answer that isn't an image type the server takes", async () => {
    // Older Safari can't write WebP and quietly hands back a PNG; that one is skipped for JPEG.
    const out = await fitToLimit(1200, 1200, async (_w, _h, _q, type) => blob(400_000, type === "image/webp" ? "image/png" : type));
    expect(out!.type).toBe("image/jpeg");
  });
});
