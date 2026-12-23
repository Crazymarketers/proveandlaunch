/**
 * Images businesses upload for their Ad tests. Tenant data: each image is encrypted with the business's own key, then
 * stored in the private R2 bucket (binding AD_IMAGES, set up by worker.ts) or, where no bucket is bound (local
 * development and tests), in research.ad_assets itself. research.ad_assets is row-level secured, and an image is only
 * ever found through its row, so one business can't reach another's image even by guessing its id.
 */
import "server-only";
import { createHash } from "node:crypto";
import type { Queryable } from "@/shared/db/client";
import { decryptAdImage, encryptAdImage } from "@/shared/security/crypto";

/** Largest ad image accepted (1.5 MB); bigger images are shrunk in the browser first. */
export const MAX_IMAGE_BYTES = 1_572_864; // 1.5 MB
/** Most images one ad test may hold. */
export const MAX_IMAGES_PER_EXPERIMENT = 20;
/** Image storage per business. */
export const BUSINESS_IMAGE_QUOTA = 200 * 1024 * 1024;

/** Image types we accept (detected from the file's bytes, never its name). */
export type ImageMime = "image/png" | "image/jpeg" | "image/webp";

/** What the file really is, from its first bytes. The name and declared type are never trusted. */
export function sniffImage(b: Uint8Array): ImageMime | null {
  const at = (i: number, xs: number[]) => b.length >= i + xs.length && xs.every((x, j) => b[i + j] === x);
  if (at(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (at(0, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (at(0, [0x52, 0x49, 0x46, 0x46]) && at(8, [0x57, 0x45, 0x42, 0x50])) return "image/webp";
  return null;
}

type Bucket = {
  put(key: string, value: Uint8Array): Promise<unknown>;
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
  delete(key: string): Promise<unknown>;
};
const bucket = () => (globalThis as { __adImagesBucket?: Bucket }).__adImagesBucket ?? null;
const keyOf = (tenantId: string, id: string) => `research/${tenantId}/${id}`;

/** Thrown when an image is refused (wrong type, too big, too many); the message is safe to show. */
export class ImageRefused extends Error {}

/** Stores one image for the business whose context q is in. The caller has checked permissions. */
export async function storeAdImage(q: Queryable, p: { tenantId: string; userId: string; bytes: Uint8Array }): Promise<{ assetId: string; mime: ImageMime; bytes: number }> {
  const mime = sniffImage(p.bytes);
  if (!mime) throw new ImageRefused("Upload a PNG, JPEG or WebP image.");
  if (p.bytes.length > MAX_IMAGE_BYTES) throw new ImageRefused("Each image can be up to 1.5 MB.");
  // Serialise per business so two uploads at once can't both slip under the storage limit.
  await q.query("select pg_advisory_xact_lock(hashtextextended('research.ad_assets:' || $1, 0))", [p.tenantId]);
  const used = (await q.query<{ n: string }>("select coalesce(sum(bytes), 0)::bigint n from research.ad_assets where tenant_id = $1", [p.tenantId])).rows[0].n;
  if (Number(used) + p.bytes.length > BUSINESS_IMAGE_QUOTA) throw new ImageRefused("Your business has used its ad image storage. Images are cleared 90 days after use.");

  const id = (await q.query<{ id: string }>("select gen_random_uuid() id")).rows[0].id;
  const enc = encryptAdImage(p.bytes, p.tenantId, id);
  const sha = createHash("sha256").update(p.bytes).digest("hex");
  const b = bucket();
  if (b) await b.put(keyOf(p.tenantId, id), enc);
  await q.query(`insert into research.ad_assets(id, tenant_id, created_by, sha256, mime, bytes, storage, ciphertext) values ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [id, p.tenantId, p.userId, sha, mime, p.bytes.length, b ? "r2" : "db", b ? null : enc]);
  return { assetId: id, mime, bytes: p.bytes.length };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True when every id is one of this business's images. */
export async function assetsBelong(q: Queryable, tenantId: string, ids: string[]): Promise<boolean> {
  const unique = [...new Set(ids)];
  if (!unique.length) return true;
  if (!unique.every((id) => UUID.test(id))) return false;
  const n = (await q.query<{ n: number }>("select count(*)::int n from research.ad_assets where tenant_id = $1 and id = any($2::uuid[])", [tenantId, unique])).rows[0].n;
  return n === unique.length;
}

/** Keeps the business's images for 90 days after the experiment that uses them last ran. */
export async function touchAssets(q: Queryable, tenantId: string, ids: string[]): Promise<void> {
  if (ids.length) await q.query("update research.ad_assets set delete_after = now() + interval '90 days' where tenant_id = $1 and id = any($2::uuid[])", [tenantId, ids]);
}

/** One image, decrypted, for the engine adapter. Only inside the business's own context; null if it isn't theirs. */
export async function readAdImage(q: Queryable, tenantId: string, assetId: string): Promise<{ bytes: Buffer; mime: ImageMime } | null> {
  if (!UUID.test(assetId)) return null;
  const r = (await q.query<{ mime: ImageMime; storage: "r2" | "db"; ciphertext: Buffer | null; sha256: string }>(
    "select mime, storage, ciphertext, sha256 from research.ad_assets where tenant_id = $1 and id = $2", [tenantId, assetId])).rows[0];
  if (!r) return null;
  let enc: Uint8Array | null = r.ciphertext;
  if (r.storage === "r2") {
    const b = bucket();
    if (!b) throw new Error("Ad image storage is not configured");
    const o = await b.get(keyOf(tenantId, assetId));
    enc = o ? new Uint8Array(await o.arrayBuffer()) : null;
  }
  if (!enc) return null;
  const bytes = decryptAdImage(enc, tenantId, assetId);
  if (createHash("sha256").update(bytes).digest("hex") !== r.sha256) throw new Error("Ad image failed its integrity check");
  return { bytes, mime: r.mime };
}

/** Scheduled, as the platform: removes images past their keep-until date, from R2 and the table. */
export async function purgeExpiredAdImages(q: Queryable, limit = 200): Promise<number> {
  const rows = (await q.query<{ id: string; tenant_id: string; storage: string }>(
    "select id, tenant_id, storage from research.ad_assets where delete_after < now() order by delete_after limit $1", [limit])).rows;
  const b = bucket();
  let deleted = 0;
  for (const r of rows) {
    if (r.storage === "r2") { if (!b) continue; await b.delete(keyOf(r.tenant_id, r.id)); }
    await q.query("delete from research.ad_assets where id = $1", [r.id]);
    deleted++;
  }
  return deleted; // not rows.length: files in the bucket are left for a server that can reach it
}
