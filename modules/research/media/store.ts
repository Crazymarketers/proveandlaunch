import "server-only";
import { createHash } from "node:crypto";
import type { Queryable } from "@/shared/db/client";
import { decryptMediaPart, encryptMediaPart } from "@/shared/security/crypto";
import {
  BUSINESS_MEDIA_QUOTA, MAX_OPEN_UPLOADS, MEDIA_LIMITS, PART_BYTES, partsFor, refusedFormatMessage, sniffAs,
  type MediaKind, type MediaMime,
} from "./formats";

/**
 * Research media storage: images, video and sound a business uploads so research can see and listen.
 *
 * A file arrives in 8 MB parts (start → every part → complete), so a 200 MB video never has to fit in one request.
 * Each part is checked against the hash the browser computed, encrypted with the business's own key (bound to the
 * file and part number) and stored in the private R2 bucket (the AD_IMAGES binding, under research/{tenant}/media/),
 * or in research.media_parts where no bucket is bound (local development and tests). Rows are row-level secured and a
 * file is only ever found through its row, so one business can't reach another's file even by guessing its id.
 *
 * Every function runs inside the caller's business transaction; the caller has checked permissions.
 */

type Bucket = {
  put(key: string, value: Uint8Array): Promise<unknown>;
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
  delete(key: string): Promise<unknown>;
};
const bucket = () => (globalThis as { __adImagesBucket?: Bucket }).__adImagesBucket ?? null;
const keyOf = (tenantId: string, assetId: string, n: number) => `research/${tenantId}/media/${assetId}/${n}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA = /^[0-9a-f]{64}$/;
/** Uploads not finished within this long are removed by the cleanup job. */
const ABANDONED_AFTER = "24 hours";

/** Thrown when a file or part is refused; the message is safe to show the person. */
export class MediaRefused extends Error {}
const refuse = (msg: string): never => { throw new MediaRefused(msg); };
const NOT_AVAILABLE = "That file isn’t available. Upload it again.";

/** The state of one file, as lists and the media service see it. */
export type MediaStatus = "uploading" | "uploaded" | "checking" | "ready" | "refused";
/** One file in a list. Never its bytes. */
export type MediaAsset = { assetId: string; kind: MediaKind; mime: MediaMime; bytes: number; status: MediaStatus; createdAt: Date; deleteAfter: Date; createdBy: string };

type Row = { id: string; kind: MediaKind; mime: MediaMime; bytes: string; parts: number; status: MediaStatus; storage: "r2" | "db"; created_by: string; created_at: Date; delete_after: Date };
async function row(q: Queryable, tenantId: string, assetId: string, lock = false): Promise<Row | null> {
  if (!UUID.test(assetId)) return null;
  return (await q.query<Row>(`select id, kind, mime, bytes, parts, status, storage, created_by, created_at, delete_after from research.media_assets
    where tenant_id = $1 and id = $2${lock ? " for update" : ""}`, [tenantId, assetId])).rows[0] ?? null;
}

/** Bytes this business stores for research: media files (finished or not) plus ad images. */
async function usedBytes(q: Queryable, tenantId: string): Promise<number> {
  const r = (await q.query<{ n: string }>(`select (coalesce((select sum(bytes) from research.media_assets where tenant_id = $1), 0)
    + coalesce((select sum(bytes) from research.ad_assets where tenant_id = $1), 0))::bigint n`, [tenantId])).rows[0];
  return Number(r.n);
}

/** Largest spoken answer for the smart brief (about 2 minutes). */
export const VOICE_MAX_BYTES = 10 * 1024 * 1024;

/**
 * Starts an upload. `head` is the file's first bytes (64 is enough): its real type is checked here, before any part
 * is sent, and the first part must start with exactly these bytes. Refuses the wrong kind, too big, an empty file, too
 * many uploads at once and going over the business's storage.
 */
export async function startUpload(q: Queryable, p: { tenantId: string; userId: string; kind: MediaKind; bytes: number; head: Uint8Array; purpose?: "research" | "voice" }) {
  const limit = MEDIA_LIMITS[p.kind];
  const voice = p.purpose === "voice";
  if (voice && p.kind !== "audio") refuse("A spoken answer is a sound recording.");
  if (voice && p.bytes > VOICE_MAX_BYTES) refuse("Keep each recording under 2 minutes.");
  if (!Number.isSafeInteger(p.bytes) || p.bytes < 1) refuse("That file is empty.");
  const sniffed = sniffAs(p.head, p.kind);
  if (!sniffed.ok) refuse(sniffed.message);
  if (sniffed.ok && sniffed.kind !== p.kind) refuse(refusedFormatMessage(p.kind));
  if (p.bytes > limit.maxBytes) refuse(`Each ${p.kind === "audio" ? "sound file" : p.kind} can be up to ${limit.label}.`);
  // Serialise per business so two uploads at once can't both slip under the limits.
  await q.query("select pg_advisory_xact_lock(hashtextextended('research.media:' || $1, 0))", [p.tenantId]);
  const open = (await q.query<{ n: number }>("select count(*)::int n from research.media_assets where tenant_id = $1 and status = 'uploading'", [p.tenantId])).rows[0].n;
  if (open >= MAX_OPEN_UPLOADS) refuse(`Your business has ${MAX_OPEN_UPLOADS} uploads in progress. Let them finish, then try again.`);
  if ((await usedBytes(q, p.tenantId)) + p.bytes > BUSINESS_MEDIA_QUOTA) refuse("Your business has used its research storage. Files are cleared 90 days after use, or delete ones you no longer need.");
  const parts = partsFor(p.bytes);
  // A spoken answer is kept a day at most (it is deleted as soon as it has been read).
  const id = (await q.query<{ id: string }>(`insert into research.media_assets(tenant_id, created_by, kind, mime, bytes, parts, storage, purpose, delete_after)
    values ($1, $2, $3, $4, $5, $6, $7, $8, now() + case when $8 = 'voice' then interval '1 day' else interval '90 days' end) returning id`,
  [p.tenantId, p.userId, p.kind, (sniffed as { mime: MediaMime }).mime, p.bytes, parts, bucket() ? "r2" : "db", voice ? "voice" : "research"])).rows[0].id;
  return { assetId: id, kind: p.kind, mime: (sniffed as { mime: MediaMime }).mime, partBytes: PART_BYTES, parts, head: Buffer.from(p.head.subarray(0, 64)).toString("base64") };
}

/**
 * Stores part `n` of an upload. Every part but the last is exactly PART_BYTES; the last holds the rest. The part must
 * match the sha256 the browser sent (so damage in transit is caught), and part 0 must start with the bytes checked
 * at the start. Sending a part again replaces it (a retry).
 */
export async function putPart(q: Queryable, p: { tenantId: string; assetId: string; n: number; bytes: Uint8Array; sha256: string; head?: Uint8Array }) {
  if (!(p.bytes instanceof Uint8Array)) refuse("That part is empty. Try again.");
  const r = await row(q, p.tenantId, p.assetId, true);
  if (!r) refuse(NOT_AVAILABLE);
  const a = r!;
  if (a.status !== "uploading") refuse("That file has already been uploaded.");
  if (!Number.isInteger(p.n) || p.n < 0 || p.n >= a.parts) refuse(`That part doesn’t belong to this file (it has ${a.parts} part${a.parts === 1 ? "" : "s"}).`);
  const total = Number(a.bytes);
  const expected = p.n < a.parts - 1 ? PART_BYTES : total - PART_BYTES * (a.parts - 1);
  if (p.bytes.length !== expected) refuse("That part is the wrong size. Start the upload again.");
  const sha = createHash("sha256").update(p.bytes).digest("hex");
  if (!SHA.test(p.sha256) || sha !== p.sha256) refuse("That part was damaged on the way. Try again.");
  if (p.n === 0) {
    const sniffed = sniffAs(p.bytes.subarray(0, 64), a.kind);
    if (!sniffed.ok || sniffed.mime !== a.mime) refuse("The file doesn’t match what was checked at the start. Start the upload again.");
  }
  const enc = encryptMediaPart(p.bytes, p.tenantId, p.assetId, p.n);
  const b = bucket();
  if (a.storage === "r2") {
    if (!b) throw new Error("Research media storage is not configured");
    await b.put(keyOf(p.tenantId, p.assetId, p.n), enc);
  }
  await q.query(`insert into research.media_parts(tenant_id, asset_id, n, bytes, sha256, ciphertext) values ($1, $2, $3, $4, $5, $6)
    on conflict (asset_id, n) do update set bytes = excluded.bytes, sha256 = excluded.sha256, ciphertext = excluded.ciphertext, created_at = now()`,
  [p.tenantId, p.assetId, p.n, p.bytes.length, sha, a.storage === "db" ? enc : null]);
  return { assetId: p.assetId, n: p.n };
}

/** Finishes an upload once every part is in: the file's hash is set and it waits for the media service's checks. */
export async function completeUpload(q: Queryable, p: { tenantId: string; assetId: string }) {
  const r = await row(q, p.tenantId, p.assetId, true);
  if (!r) refuse(NOT_AVAILABLE);
  const a = r!;
  if (a.status !== "uploading") refuse("That file has already been uploaded.");
  const parts = (await q.query<{ n: number; bytes: number; sha256: string }>("select n, bytes, sha256 from research.media_parts where tenant_id = $1 and asset_id = $2 order by n", [p.tenantId, p.assetId])).rows;
  const sum = parts.reduce((s, x) => s + x.bytes, 0);
  if (parts.length !== a.parts || sum !== Number(a.bytes)) refuse(`The file is still uploading (${parts.length} of ${a.parts} parts in). Send the missing parts, then finish.`);
  const sha = createHash("sha256").update(parts.map((x) => x.sha256).join("")).digest("hex");
  await q.query("update research.media_assets set status = 'uploaded', sha256 = $3, completed_at = now() where tenant_id = $1 and id = $2", [p.tenantId, p.assetId, sha]);
  return { assetId: a.id, kind: a.kind, mime: a.mime, bytes: Number(a.bytes), status: "uploaded" as MediaStatus };
}

/**
 * The file's parts in order, each decrypted and checked, one at a time, for sending to the media service. Use this for
 * video and sound: a 200 MB file never has to sit in memory at once (the hosting limit is 128 MB). Only inside the
 * file's own business; yields nothing for another business's file or an unfinished or refused one.
 */
export async function* readMediaParts(q: Queryable, tenantId: string, assetId: string): AsyncGenerator<Buffer> {
  const a = await row(q, tenantId, assetId);
  if (!a || a.status === "uploading" || a.status === "refused") return;
  const parts = (await q.query<{ n: number; sha256: string; ciphertext: Buffer | null }>(
    `select n, sha256, ${a.storage === "db" ? "ciphertext" : "null::bytea ciphertext"} from research.media_parts where tenant_id = $1 and asset_id = $2 order by n`, [tenantId, assetId])).rows;
  if (parts.length !== a.parts) throw new Error("Research media is missing parts");
  for (const part of parts) {
    let enc: Uint8Array | null = part.ciphertext;
    if (a.storage === "r2") {
      const b = bucket();
      if (!b) throw new Error("Research media storage is not configured");
      const o = await b.get(keyOf(tenantId, assetId, part.n));
      enc = o ? new Uint8Array(await o.arrayBuffer()) : null;
    }
    if (!enc) throw new Error("Research media is missing parts");
    const plain = decryptMediaPart(enc, tenantId, assetId, part.n);
    if (createHash("sha256").update(plain).digest("hex") !== part.sha256) throw new Error("Research media failed its integrity check");
    yield plain;
  }
}

/** The file's kind and type, for whoever streams its parts. Null for another business's file. */
export async function mediaInfo(q: Queryable, tenantId: string, assetId: string): Promise<{ kind: MediaKind; mime: MediaMime; bytes: number; parts: number; status: MediaStatus } | null> {
  const a = await row(q, tenantId, assetId);
  return a ? { kind: a.kind, mime: a.mime, bytes: Number(a.bytes), parts: a.parts, status: a.status } : null;
}

/** The whole file in memory. Images and short sound only (up to 10 MB); stream anything bigger with readMediaParts. */
export async function readMediaAsset(q: Queryable, tenantId: string, assetId: string): Promise<{ bytes: Buffer; mime: MediaMime; kind: MediaKind } | null> {
  const a = await row(q, tenantId, assetId);
  if (!a || a.status === "uploading" || a.status === "refused") return null;
  if (Number(a.bytes) > MEDIA_LIMITS.image.maxBytes) throw new Error("Stream files over 10 MB with readMediaParts");
  const out: Buffer[] = [];
  for await (const p of readMediaParts(q, tenantId, assetId)) out.push(p);
  return { bytes: Buffer.concat(out), mime: a.mime, kind: a.kind };
}

/** Removes a file's stored parts from R2 (the rows go with the file's row). */
async function dropObjects(tenantId: string, assetId: string, storage: string, parts: number) {
  if (storage !== "r2") return;
  const b = bucket();
  if (!b) throw new Error("Research media storage is not configured");
  for (let n = 0; n < parts; n++) await b.delete(keyOf(tenantId, assetId, n));
}

/** Deletes one file. `who` decides: the uploader, or anyone allowed to approve research (owners and leads). */
export async function deleteAsset(q: Queryable, p: { tenantId: string; assetId: string; userId: string; mayDeleteAny: boolean }) {
  const r = await row(q, p.tenantId, p.assetId, true);
  if (!r) refuse(NOT_AVAILABLE);
  const a = r!;
  if (a.created_by !== p.userId && !p.mayDeleteAny) refuse("Only the person who uploaded it, a marketing lead or the owner can delete this file.");
  await dropObjects(p.tenantId, a.id, a.storage, a.parts);
  await q.query("delete from research.media_assets where tenant_id = $1 and id = $2", [p.tenantId, a.id]);
  return { assetId: a.id, kind: a.kind, bytes: Number(a.bytes) };
}

/** True when every id is one of this business's finished files of an allowed kind. */
export async function mediaBelongs(q: Queryable, tenantId: string, ids: string[], kinds: MediaKind[] = ["image", "video", "audio"]): Promise<boolean> {
  const unique = [...new Set(ids)];
  if (!unique.length) return true;
  if (!unique.every((id) => UUID.test(id))) return false;
  const n = (await q.query<{ n: number }>(`select count(*)::int n from research.media_assets where tenant_id = $1 and id = any($2::uuid[])
    and status in ('uploaded','checking','ready') and kind = any($3::text[]) and purpose = 'research'`, [tenantId, unique, kinds])).rows[0].n;
  return n === unique.length;
}

/**
 * Whether the business's files are ready to use in a run: refused files come back with their reason, files still being
 * seen and heard are counted as waiting. Ids that don't belong to the business count as missing.
 */
export async function mediaReadiness(q: Queryable, tenantId: string, ids: string[]): Promise<{ waiting: number; missing: number; refused: string[] }> {
  const unique = [...new Set(ids)].filter((id) => UUID.test(id));
  if (!unique.length) return { waiting: 0, missing: ids.length ? new Set(ids).size : 0, refused: [] };
  const rows = (await q.query<{ status: MediaStatus; refusal: string | null }>("select status, refusal from research.media_assets where tenant_id = $1 and id = any($2::uuid[]) and purpose = 'research'", [tenantId, unique])).rows;
  return {
    waiting: rows.filter((r) => r.status !== "ready" && r.status !== "refused").length,
    missing: new Set(ids).size - rows.length,
    refused: rows.filter((r) => r.status === "refused").map((r) => r.refusal ?? "It couldn’t be used."),
  };
}

/** Keeps the business's files for 90 days after the experiment that uses them last ran. */
export async function touchMedia(q: Queryable, tenantId: string, ids: string[]): Promise<void> {
  if (ids.length) await q.query("update research.media_assets set delete_after = now() + interval '90 days' where tenant_id = $1 and id = any($2::uuid[])", [tenantId, ids]);
}

/** The business's files, newest first. */
export async function listAssets(q: Queryable, tenantId: string, limit = 200): Promise<MediaAsset[]> {
  const rows = (await q.query<Row>(`select id, kind, mime, bytes, parts, status, storage, created_by, created_at, delete_after from research.media_assets
    where tenant_id = $1 and purpose = 'research' order by created_at desc, id limit $2`, [tenantId, limit])).rows;
  return rows.map((r) => ({ assetId: r.id, kind: r.kind, mime: r.mime, bytes: Number(r.bytes), status: r.status, createdAt: r.created_at, deleteAfter: r.delete_after, createdBy: r.created_by }));
}

/** Scheduled, as the platform: removes files past their delete date and uploads abandoned for a day. */
export async function purgeExpiredMedia(q: Queryable, limit = 200): Promise<number> {
  const rows = (await q.query<{ id: string; tenant_id: string; storage: string; parts: number }>(
    `select id, tenant_id, storage, parts from research.media_assets
     where delete_after < now() or (status = 'uploading' and created_at < now() - interval '${ABANDONED_AFTER}')
     order by delete_after limit $1`, [limit])).rows;
  let n = 0;
  for (const r of rows) {
    if (r.storage === "r2" && !bucket()) continue;
    await dropObjects(r.tenant_id, r.id, r.storage, r.parts);
    await q.query("delete from research.media_assets where id = $1", [r.id]);
    n++;
  }
  return n;
}
