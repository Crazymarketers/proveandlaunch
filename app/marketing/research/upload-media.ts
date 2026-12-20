/**
 * Uploads a research file from the browser: the server checks its real type from the first 64 bytes, then the file
 * goes up in 8 MB parts, each with its sha256 so damage on the way is caught, then the upload is finished and the file
 * is checked and looked at in the background. The file's name never leaves the browser.
 */
"use client";
import { completeMediaUploadAction, startMediaUploadAction } from "./actions";

/** The kinds of research file the upload accepts. */
export type MediaKind = "image" | "video" | "audio";
/** The answer to uploading a research file: its id, or a plain error. */
export type Uploaded = { ok: true; assetId: string } | { ok: false; error: string };

/** The kind of a chosen file from its browser type (the server checks the real bytes). */
export function kindOf(file: { type: string }): MediaKind | null {
  const t = file.type.split("/")[0];
  return t === "image" || t === "video" || t === "audio" ? t : null;
}

/** Byte ranges of each part of a file of `size` in parts of `partBytes`. */
export function partRanges(size: number, partBytes: number): [number, number][] {
  const out: [number, number][] = [];
  for (let at = 0; at < size; at += partBytes) out.push([at, Math.min(size, at + partBytes)]);
  return out.length ? out : [[0, 0]];
}

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));

/** Uploads `file` as `kind`; `onProgress` gets 0–100. Each part is tried twice before giving up. */
export async function uploadMedia(file: Blob, kind: MediaKind, opts: { purpose?: "research" | "voice"; onProgress?: (pct: number) => void } = {}): Promise<Uploaded> {
  try {
    const head = new Uint8Array(await file.slice(0, 64).arrayBuffer());
    const s = await startMediaUploadAction({ kind, bytes: file.size, head: b64(head), purpose: opts.purpose });
    if (!s.ok) return { ok: false, error: s.error };
    const ranges = partRanges(file.size, s.data.partBytes);
    for (let n = 0; n < ranges.length; n++) {
      const bytes = await file.slice(...ranges[n]).arrayBuffer();
      const sha = hex(await crypto.subtle.digest("SHA-256", bytes));
      let r: Response | null = null;
      for (let attempt = 0; attempt < 2 && !(r?.ok); attempt++) {
        r = await fetch(`/api/research/media/${s.data.assetId}/parts/${n}`, { method: "PUT", body: bytes, headers: { "x-content-sha256": sha, "content-type": "application/octet-stream" }, credentials: "same-origin" }).catch(() => null);
        if (r && r.status < 500 && !r.ok) break; // a refusal: trying again won't help
      }
      if (!r?.ok) {
        const body = await r?.json().catch(() => null) as { error?: string } | null;
        return { ok: false, error: body?.error ?? "The upload stopped part way. Check your connection and try again." };
      }
      opts.onProgress?.(Math.round(((n + 1) / ranges.length) * 95));
    }
    const c = await completeMediaUploadAction(s.data.assetId);
    if (!c.ok) return { ok: false, error: c.error };
    opts.onProgress?.(100);
    return { ok: true, assetId: s.data.assetId };
  } catch {
    return { ok: false, error: "The upload didn’t go through. Try again." };
  }
}
