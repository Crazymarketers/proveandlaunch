/**
 * Shrinks an Ad test image in the browser so it fits the server's 1.5 MB limit before it is sent.
 *
 * Why: images reach the server through a server action, which takes at most 2 MB. A bigger file (a 3 MB PNG export is
 * common) was refused by Next.js before our code ran, so the person only saw "The upload didn't go through". Fitting it
 * here means a big image just works, and the server still checks the real type and size of whatever arrives.
 *
 * The pure parts (needsFitting, scaledSize, fitToLimit) are tested; fitAdImage does the drawing with the browser's canvas.
 */

/** The server's limit (products/prove/research/ad-images.ts MAX_IMAGE_BYTES); a test keeps the two equal. */
export const AD_IMAGE_MAX_BYTES = 1_572_864;
const ACCEPTED = ["image/png", "image/jpeg", "image/webp"];
/** Long-side caps tried in turn: plenty for an ad, and each step roughly halves the pixels. */
const SIDES = [2048, 1600, 1280, 1024];
const QUALITIES = [0.9, 0.8, 0.7, 0.6];
const TYPES = ["image/webp", "image/jpeg"] as const;

type Sized = { size: number; type: string };
/** Draws the image at w×h and encodes it; null when the browser can't. */
export type Encode<B extends Sized = Sized> = (w: number, h: number, quality: number, type: (typeof TYPES)[number]) => Promise<B | null>;

/** True when the file can't go to the server as it is (too big, or not PNG, JPEG or WebP). */
export function needsFitting(f: Sized): boolean {
  return f.size > AD_IMAGE_MAX_BYTES || !ACCEPTED.includes(f.type);
}

/** The width and height with the long side at most `maxSide`, shape kept. Never scales up. */
export function scaledSize(w: number, h: number, maxSide: number): { width: number; height: number } {
  const k = Math.min(1, maxSide / Math.max(w, h));
  return { width: Math.max(1, Math.round(w * k)), height: Math.max(1, Math.round(h * k)) };
}

/** Tries WebP then JPEG, high quality first, then smaller sizes, and returns the first result under the limit. */
export async function fitToLimit<B extends Sized>(w: number, h: number, encode: Encode<B>): Promise<B | null> {
  for (const side of SIDES) {
    const { width, height } = scaledSize(w, h, side);
    for (const type of TYPES) {
      for (const q of QUALITIES) {
        const out = await encode(width, height, q, type);
        if (!out || out.type !== type) break; // this browser can't write this type: try the next one
        if (out.size <= AD_IMAGE_MAX_BYTES) return out;
      }
    }
  }
  return null;
}

/**
 * The file itself when it already fits; otherwise a smaller WebP or JPEG copy. Null when it can't be read as an image
 * or can't be brought under the limit. Runs only in the browser.
 */
export async function fitAdImage(file: File): Promise<Blob | null> {
  if (!needsFitting(file)) return file;
  let bmp: ImageBitmap;
  try { bmp = await createImageBitmap(file); } catch { return null; }
  try {
    const canvas = document.createElement("canvas");
    const encode: Encode<Blob> = (width, height, quality, type) => {
      canvas.width = width; canvas.height = height;
      const g = canvas.getContext("2d");
      if (!g) return Promise.resolve(null);
      if (type === "image/jpeg") { g.fillStyle = "#fff"; g.fillRect(0, 0, width, height); } // JPEG has no see-through parts
      else g.clearRect(0, 0, width, height);
      g.drawImage(bmp, 0, 0, width, height);
      return new Promise((done) => canvas.toBlob((b) => done(b), type, quality));
    };
    return await fitToLimit(bmp.width, bmp.height, encode);
  } finally { bmp.close(); }
}
