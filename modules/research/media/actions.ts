import "server-only";
import { z } from "zod";
import { can, type Actor } from "@/modules/identity/permissions";
import { assertWritable } from "@/modules/billing/standing";
import { withPlatform, SYSTEM_USER_ID } from "@/shared/db/tenant";
import { audit } from "@/shared/security/audit";
import { assertStorageReady, ok, refuse, tx, type Ctx, type Result } from "../tx";
import { MEDIA_KINDS, type MediaKind, type MediaMime } from "./formats";
import { MediaRefused, completeUpload, deleteAsset, listAssets, purgeExpiredMedia, putPart, startUpload, type MediaAsset, type MediaStatus } from "./store";

/**
 * What people can do with research media, each checked on the server (research.workspace: owners, marketing leads
 * and marketing members; never salespeople) in one business transaction. Uploads and deletes are audited with the
 * file's kind, type and size only, never its bytes or name.
 */

type Meta = { ip: string; userAgent: string };
const writable = (c: Ctx) => assertWritable(c.q, c.tenantId, c.actor.role === "owner" ? "owner" : "team");

/** Turns a refused file into a refusal on the "file" field the screen shows. */
async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (e) { if (e instanceof MediaRefused) refuse(e.message, "file"); throw e; }
}

const StartSchema = z.object({ kind: z.enum(MEDIA_KINDS, { message: "Pick an image, a video or a sound file" }), bytes: z.number().int(), head: z.instanceof(Uint8Array),
  /** "voice": a spoken answer for the smart brief (audio, up to 10 MB, kept a day at most). */
  purpose: z.enum(["research", "voice"]).default("research") }).strict();

/** Starts an upload: checks the file's real type from its first bytes, its size and the business's storage. */
export function startMediaUpload(actor: Actor, _meta: Meta, input: { kind: MediaKind; bytes: number; head: Uint8Array; purpose?: "research" | "voice" }): Promise<Result<{ assetId: string; kind: MediaKind; mime: MediaMime; partBytes: number; parts: number }>> {
  return tx(actor, async (c) => {
    const p = StartSchema.parse(input);
    await writable(c);
    assertStorageReady("research file upload"); // before anything is saved, so nothing is left half-started
    const s = await guarded(() => startUpload(c.q, { tenantId: c.tenantId, userId: c.userId, kind: p.kind, bytes: p.bytes, head: p.head, purpose: p.purpose }));
    return ok({ assetId: s.assetId, kind: s.kind, mime: s.mime, partBytes: s.partBytes, parts: s.parts }, "Upload started");
  });
}

/** Stores one part of an upload after checking its size and hash. */
export function putMediaPart(actor: Actor, _meta: Meta, input: { assetId: string; n: number; bytes: Uint8Array; sha256: string }): Promise<Result<{ assetId: string; n: number }>> {
  return tx(actor, async (c) => {
    await writable(c);
    const r = await guarded(() => putPart(c.q, { tenantId: c.tenantId, assetId: String(input.assetId), n: input.n, bytes: input.bytes, sha256: String(input.sha256) }));
    return ok(r, "Part received");
  });
}

/** Finishes an upload once every part is in. */
export function completeMediaUpload(actor: Actor, meta: Meta, input: { assetId: string }): Promise<Result<{ assetId: string; kind: MediaKind; mime: MediaMime; bytes: number; status: MediaStatus }>> {
  return tx(actor, async (c) => {
    await writable(c);
    const a = await guarded(() => completeUpload(c.q, { tenantId: c.tenantId, assetId: String(input.assetId) }));
    await audit(c.q, { action: "research.media_uploaded", targetType: "research_media_asset", targetId: a.assetId, ip: meta.ip, userAgent: meta.userAgent,
      metadata: { kind: a.kind, mime: a.mime, bytes: a.bytes } });
    return ok(a, "File uploaded");
  });
}

/** Deletes a file: its uploader, an owner or a marketing lead. */
export function deleteMediaAsset(actor: Actor, meta: Meta, assetId: string): Promise<Result<{ assetId: string }>> {
  return tx(actor, async (c) => {
    const a = await guarded(() => deleteAsset(c.q, { tenantId: c.tenantId, assetId: String(assetId), userId: c.userId, mayDeleteAny: can(actor, "research.approve", { tenantId: c.tenantId }) }));
    await audit(c.q, { action: "research.media_deleted", targetType: "research_media_asset", targetId: a.assetId, ip: meta.ip, userAgent: meta.userAgent,
      metadata: { kind: a.kind, bytes: a.bytes } });
    return ok({ assetId: a.assetId }, "File deleted");
  });
}

/** The business's research files, newest first. */
export function listMediaAssets(actor: Actor): Promise<Result<MediaAsset[]>> {
  return tx(actor, async (c) => ok(await listAssets(c.q, c.tenantId)));
}

/** Scheduled: clears files past their 90-day keep-until date and uploads abandoned for a day. */
export function purgeMedia(): Promise<number> {
  return withPlatform({ userId: SYSTEM_USER_ID }, (q) => purgeExpiredMedia(q));
}
