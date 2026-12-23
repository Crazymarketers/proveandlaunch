import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import * as Research from "@/products/prove/research";
import { PART_BYTES, BUSINESS_MEDIA_QUOTA, MAX_OPEN_UPLOADS } from "@/products/prove/research/media/formats";
import { readMediaAsset, readMediaParts } from "@/products/prove/research/media/store";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withSystem, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

const meta = { ip: "203.0.113.7", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ok = <T>(r: Research.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const err = <T>(r: Research.Result<T>): string => { if (r.ok) throw new Error("expected a refusal"); return r.error; };
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** An MP4-looking file of `size` bytes with a recognisable pattern. */
const MP4 = (size: number) => { const b = new Uint8Array(size); for (let i = 0; i < size; i++) b[i] = (i * 7) % 251; b.set([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]); return b; };
const MP3 = (size: number) => { const b = new Uint8Array(size).fill(0x55); b.set([0x49, 0x44, 0x33, 4, 0]); return b; };
const PNG = (size: number) => { const b = new Uint8Array(size).fill(3); b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]); return b; };
const SVG = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
const head = (b: Uint8Array) => b.subarray(0, 64);
const parts = (b: Uint8Array) => Array.from({ length: Math.ceil(b.length / PART_BYTES) }, (_, n) => b.subarray(n * PART_BYTES, (n + 1) * PART_BYTES));

/** Uploads a whole file the way the screen does: start, every part, complete. */
async function upload(actor: Actor, kind: "image" | "video" | "audio", file: Uint8Array) {
  const s = ok(await Research.startMediaUpload(actor, meta, { kind, bytes: file.length, head: head(file) }));
  for (const [n, p] of parts(file).entries()) ok(await Research.putMediaPart(actor, meta, { assetId: s.assetId, n, bytes: p, sha256: sha(p) }));
  return ok(await Research.completeMediaUpload(actor, meta, { assetId: s.assetId }));
}

let owner: Actor, lead: Actor, member: Actor, rep: Actor, other: Actor;
beforeAll(async () => {
  const t = await makeTenant(`Media Co ${randomUUID().slice(0, 4)}`), o = await makeTenant(`Other Media ${randomUUID().slice(0, 4)}`);
  await db("insert into billing.accounts(tenant_id) values ($1), ($2)", [t, o]);
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  lead = { userId: await makeUser(t, "marketing_lead"), tenantId: t, role: "marketing_lead" };
  member = { userId: await makeUser(t, "marketing_member"), tenantId: t, role: "marketing_member" };
  rep = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  other = { userId: await makeUser(o, "owner"), tenantId: o, role: "owner" };
});
afterEach(async () => {
  delete (globalThis as { __adImagesBucket?: unknown }).__adImagesBucket;
  await db("delete from research.media_assets where tenant_id = any($1)", [[owner.tenantId, other.tenantId]]);
});

describe("when file storage isn't set up on the server", () => {
  it("refuses at the start with a plain message, logs the reason, and leaves nothing half-started", async () => {
    const saved = process.env.RECORDINGS_ENCRYPTION_KEY;
    delete process.env.RECORDINGS_ENCRYPTION_KEY;
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const msg = err(await Research.startMediaUpload(owner, meta, { kind: "image", bytes: 1000, head: head(PNG(1000)) }));
      expect(msg).toMatch(/aren’t switched on/);
      expect(msg).not.toMatch(/RECORDINGS|ENCRYPTION|key/i);
      expect(logged.mock.calls.flat().join(" ")).toMatch(/RECORDINGS_ENCRYPTION_KEY/);
      expect((await db<{ n: number }>("select count(*)::int n from research.media_assets where tenant_id = $1", [owner.tenantId]))[0].n).toBe(0);
    } finally { process.env.RECORDINGS_ENCRYPTION_KEY = saved; logged.mockRestore(); }
  });
});

describe("permissions", () => {
  it("owners, marketing leads and marketing members can upload; salespeople can't", async () => {
    for (const a of [owner, lead, member]) expect((await upload(a, "audio", MP3(1000))).status).toBe("uploaded");
    await expect(Research.startMediaUpload(rep, meta, { kind: "audio", bytes: 1000, head: head(MP3(1000)) })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(Research.listMediaAssets(rep)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("the uploader, an owner or a lead can delete a file; another member can't", async () => {
    const mine = await upload(member, "audio", MP3(500));
    const member2: Actor = { userId: await makeUser(member.tenantId, "marketing_member"), tenantId: member.tenantId, role: "marketing_member" };
    expect(err(await Research.deleteMediaAsset(member2, meta, mine.assetId))).toMatch(/uploaded it|lead|owner/);
    ok(await Research.deleteMediaAsset(member, meta, mine.assetId));
    const b = await upload(member, "audio", MP3(500));
    ok(await Research.deleteMediaAsset(lead, meta, b.assetId));
    const c = await upload(member, "audio", MP3(500));
    ok(await Research.deleteMediaAsset(owner, meta, c.assetId));
  });
});

describe("tenant isolation", () => {
  it("another business can't see, add parts to, complete, read or delete a file, even with its id", async () => {
    const file = MP4(2000);
    const s = ok(await Research.startMediaUpload(owner, meta, { kind: "video", bytes: file.length, head: head(file) }));
    expect(err(await Research.putMediaPart(other, meta, { assetId: s.assetId, n: 0, bytes: file, sha256: sha(file) }))).toMatch(/isn.t available/);
    ok(await Research.putMediaPart(owner, meta, { assetId: s.assetId, n: 0, bytes: file, sha256: sha(file) }));
    expect(err(await Research.completeMediaUpload(other, meta, { assetId: s.assetId }))).toMatch(/isn.t available/);
    ok(await Research.completeMediaUpload(owner, meta, { assetId: s.assetId }));
    expect(ok(await Research.listMediaAssets(other)).map((a) => a.assetId)).not.toContain(s.assetId);
    expect(err(await Research.deleteMediaAsset(other, meta, s.assetId))).toMatch(/isn.t available/);
    expect(await withSystem(other.tenantId!, (q) => readMediaAsset(q, other.tenantId!, s.assetId))).toBeNull();
    expect(await withSystem(other.tenantId!, (q) => readMediaAsset(q, owner.tenantId!, s.assetId))).toBeNull();
    const leaked = await withSystem(other.tenantId!, async (q) => { const xs: Buffer[] = []; for await (const p of readMediaParts(q, owner.tenantId!, s.assetId)) xs.push(p); return xs.length; });
    expect(leaked).toBe(0);
  });

  it("row-level security hides one business's media rows from another, even with a raw query", async () => {
    const a = await upload(owner, "audio", MP3(300));
    const seen = await withTenant({ tenantId: other.tenantId!, userId: other.userId, role: "owner" }, async (q) =>
      (await q.query("select (select count(*) from research.media_assets where id = $1)::int a, (select count(*) from research.media_parts where asset_id = $1)::int p", [a.assetId])).rows[0]);
    expect(seen).toEqual({ a: 0, p: 0 });
  });

  it("salespeople see no media rows at all, even in their own business", async () => {
    await upload(owner, "audio", MP3(300));
    const n = await withTenant({ tenantId: rep.tenantId!, userId: rep.userId, role: "sales" }, async (q) => (await q.query<{ n: number }>("select count(*)::int n from research.media_assets")).rows[0].n);
    expect(n).toBe(0);
  });
});

describe("checks", () => {
  it("refuses a file whose bytes aren't an accepted type, whatever the declared kind", async () => {
    expect(err(await Research.startMediaUpload(owner, meta, { kind: "image", bytes: SVG.length, head: head(SVG) }))).toMatch(/SVG/);
  });

  it("refuses a file that is a different kind from the one chosen", async () => {
    const f = MP3(400);
    expect(err(await Research.startMediaUpload(owner, meta, { kind: "video", bytes: f.length, head: head(f) }))).toMatch(/Upload a video: MP4, MOV, M4V or WebM/);
  });

  it("refuses files over the size limit for their kind, and an empty file", async () => {
    expect(err(await Research.startMediaUpload(owner, meta, { kind: "image", bytes: 10 * 1024 * 1024 + 1, head: head(PNG(100)) }))).toMatch(/10 MB/);
    expect(err(await Research.startMediaUpload(owner, meta, { kind: "audio", bytes: 50 * 1024 * 1024 + 1, head: head(MP3(100)) }))).toMatch(/50 MB/);
    expect(err(await Research.startMediaUpload(owner, meta, { kind: "video", bytes: 200 * 1024 * 1024 + 1, head: head(MP4(100)) }))).toMatch(/200 MB/);
    expect(err(await Research.startMediaUpload(owner, meta, { kind: "audio", bytes: 0, head: head(MP3(100)) }))).toMatch(/empty/);
  });

  it("refuses a first part that doesn't start with the bytes checked at the start", async () => {
    const f = MP4(1000);
    const s = ok(await Research.startMediaUpload(owner, meta, { kind: "video", bytes: f.length, head: head(f) }));
    const swapped = new Uint8Array(f); swapped.set(SVG.subarray(0, 64));
    expect(err(await Research.putMediaPart(owner, meta, { assetId: s.assetId, n: 0, bytes: swapped, sha256: sha(swapped) }))).toMatch(/doesn.t match/);
  });

  it("refuses a part whose hash doesn't match (damaged in transit), a part number out of range, and a wrong part size", async () => {
    const f = MP4(PART_BYTES + 10);
    const s = ok(await Research.startMediaUpload(owner, meta, { kind: "video", bytes: f.length, head: head(f) }));
    expect(s.parts).toBe(2);
    const [p0, p1] = parts(f);
    expect(err(await Research.putMediaPart(owner, meta, { assetId: s.assetId, n: 0, bytes: p0, sha256: sha(p1) }))).toMatch(/damaged/);
    expect(err(await Research.putMediaPart(owner, meta, { assetId: s.assetId, n: 2, bytes: p1, sha256: sha(p1) }))).toMatch(/part/);
    expect(err(await Research.putMediaPart(owner, meta, { assetId: s.assetId, n: 0, bytes: p1, sha256: sha(p1) }))).toMatch(/size/);
    expect(err(await Research.putMediaPart(owner, meta, { assetId: s.assetId, n: 1, bytes: p0, sha256: sha(p0) }))).toMatch(/size/);
  });

  it("won't complete until every part is in; a part sent twice replaces itself", async () => {
    const f = MP4(PART_BYTES + 10);
    const s = ok(await Research.startMediaUpload(owner, meta, { kind: "video", bytes: f.length, head: head(f) }));
    const [p0, p1] = parts(f);
    ok(await Research.putMediaPart(owner, meta, { assetId: s.assetId, n: 1, bytes: p1, sha256: sha(p1) }));
    expect(err(await Research.completeMediaUpload(owner, meta, { assetId: s.assetId }))).toMatch(/still uploading|missing/i);
    ok(await Research.putMediaPart(owner, meta, { assetId: s.assetId, n: 0, bytes: p0, sha256: sha(p0) }));
    ok(await Research.putMediaPart(owner, meta, { assetId: s.assetId, n: 0, bytes: p0, sha256: sha(p0) }));
    const done = ok(await Research.completeMediaUpload(owner, meta, { assetId: s.assetId }));
    expect(done).toMatchObject({ kind: "video", mime: "video/mp4", bytes: f.length, status: "uploaded" });
    // No more parts after completion.
    expect(err(await Research.putMediaPart(owner, meta, { assetId: s.assetId, n: 0, bytes: p0, sha256: sha(p0) }))).toMatch(/already/);
  });

  it("refuses an id that isn't a uuid without touching the database", async () => {
    expect(err(await Research.putMediaPart(owner, meta, { assetId: "1; drop table x", n: 0, bytes: MP3(10), sha256: sha(MP3(10)) }))).toMatch(/isn.t available/);
  });

  it("limits uploads in progress per business", async () => {
    const f = MP3(100);
    for (let i = 0; i < MAX_OPEN_UPLOADS; i++) ok(await Research.startMediaUpload(owner, meta, { kind: "audio", bytes: 100, head: head(f) }));
    expect(err(await Research.startMediaUpload(owner, meta, { kind: "audio", bytes: 100, head: head(f) }))).toMatch(/uploads in progress/);
  });

  it("refuses once the business has used its storage (ad images count too)", async () => {
    await db(`insert into research.media_assets(tenant_id, created_by, kind, mime, bytes, parts, status, storage, sha256)
      select $1, $2, 'video', 'video/mp4', 209715200, 25, 'ready', 'r2', repeat('a', 64) from generate_series(1, $3::int)`,
    [owner.tenantId, owner.userId, Math.floor(BUSINESS_MEDIA_QUOTA / 209715200)]);
    expect(err(await Research.startMediaUpload(owner, meta, { kind: "video", bytes: 209715200, head: head(MP4(100)) }))).toMatch(/storage/);
  });
});

describe("storage", () => {
  it("stores parts encrypted (never the plain bytes) and reads the file back whole for its own business", async () => {
    const f = MP4(PART_BYTES + 500);
    const a = await upload(owner, "video", f);
    const rows = await db<{ ciphertext: Buffer }>("select ciphertext from research.media_parts where asset_id = $1 order by n", [a.assetId]);
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(Buffer.from(r.ciphertext).includes(Buffer.from(f.subarray(100, 140)))).toBe(false);
    const back = await withSystem(owner.tenantId!, async (q) => { const xs: Buffer[] = []; for await (const p of readMediaParts(q, owner.tenantId!, a.assetId)) xs.push(p); return xs; });
    expect(back.map((x) => x.length)).toEqual([PART_BYTES, 500]);
    expect(Buffer.compare(Buffer.concat(back), Buffer.from(f))).toBe(0);
    // Over 10 MB must be streamed, never read whole.
    const big = await upload(owner, "video", MP4(10 * 1024 * 1024 + 1));
    await expect(withSystem(owner.tenantId!, (q) => readMediaAsset(q, owner.tenantId!, big.assetId))).rejects.toThrow(/Stream/);
  });

  it("uses the R2 bucket when it is bound, one encrypted object per part, and deletes them with the file", async () => {
    const objects = new Map<string, Uint8Array>();
    (globalThis as { __adImagesBucket?: unknown }).__adImagesBucket = {
      put: async (k: string, v: Uint8Array) => { objects.set(k, new Uint8Array(v)); },
      get: async (k: string) => (objects.has(k) ? { arrayBuffer: async () => objects.get(k)!.slice().buffer } : null),
      delete: async (k: string) => { objects.delete(k); },
    };
    const f = MP4(PART_BYTES + 500);
    const a = await upload(owner, "video", f);
    expect([...objects.keys()].sort()).toEqual([`research/${owner.tenantId}/media/${a.assetId}/0`, `research/${owner.tenantId}/media/${a.assetId}/1`]);
    expect((await db("select ciphertext from research.media_parts where asset_id = $1 and ciphertext is not null", [a.assetId])).length).toBe(0);
    const back = await withSystem(owner.tenantId!, async (q) => { const xs: Buffer[] = []; for await (const p of readMediaParts(q, owner.tenantId!, a.assetId)) xs.push(p); return Buffer.concat(xs); });
    expect(Buffer.compare(back, Buffer.from(f))).toBe(0);
    ok(await Research.deleteMediaAsset(owner, meta, a.assetId));
    expect(objects.size).toBe(0);
  });

  it("a tampered part fails its check on read", async () => {
    const a = await upload(owner, "audio", MP3(900));
    // Flip every bit of one byte: writing a fixed 0xff did nothing when that byte already was 0xff (1 run in 256).
    await db("update research.media_parts set ciphertext = set_byte(ciphertext, 40, get_byte(ciphertext, 40) # 255) where asset_id = $1", [a.assetId]);
    await expect(withSystem(owner.tenantId!, (q) => readMediaAsset(q, owner.tenantId!, a.assetId))).rejects.toThrow();
  });

  it("the cleanup removes files past their delete date and uploads abandoned for a day", async () => {
    const old = await upload(owner, "audio", MP3(300));
    const s = ok(await Research.startMediaUpload(owner, meta, { kind: "audio", bytes: 300, head: head(MP3(300)) }));
    const kept = await upload(owner, "audio", MP3(300));
    await db("update research.media_assets set delete_after = now() - interval '1 minute' where id = $1", [old.assetId]);
    await asOwner("update research.media_assets set created_at = now() - interval '25 hours' where id = $1", [s.assetId]);
    expect(await Research.purgeMedia()).toBe(2);
    expect((await db("select id from research.media_assets where tenant_id = $1", [owner.tenantId])).map((r) => r.id)).toEqual([kept.assetId]);
  });
});

describe("audit", () => {
  it("logs upload and delete with type and size only, never bytes or names", async () => {
    const a = await upload(owner, "audio", MP3(321));
    ok(await Research.deleteMediaAsset(owner, meta, a.assetId));
    const rows = await db<{ action: string; metadata: Record<string, unknown> }>("select action, metadata from platform.audit_log where target_id = $1 order by id", [a.assetId]);
    expect(rows).toEqual([
      { action: "research.media_uploaded", metadata: { kind: "audio", mime: "audio/mpeg", bytes: 321 } },
      { action: "research.media_deleted", metadata: { kind: "audio", bytes: 321 } },
    ]);
  });
});

describe("list", () => {
  it("lists the business's files newest first with kind, type, size, state and delete date", async () => {
    const a = await upload(owner, "audio", MP3(100));
    const b = await upload(lead, "image", PNG(100));
    const list = ok(await Research.listMediaAssets(member));
    expect(list.slice(0, 2).map((x) => x.assetId)).toEqual([b.assetId, a.assetId]);
    expect(list[0]).toMatchObject({ kind: "image", mime: "image/png", bytes: 100, status: "uploaded" });
    expect(list[0].deleteAfter).toBeInstanceOf(Date);
  });
});
