import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { randomUUID } from "node:crypto";
import * as Research from "@/products/prove/research";
import { MAX_IMAGE_BYTES, BUSINESS_IMAGE_QUOTA, readAdImage, sniffImage } from "@/products/prove/research/ad-images";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withSystem } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, acceptDisclaimer, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

const meta = { ip: "203.0.113.7", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ok = <T>(r: Research.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const err = <T>(r: Research.Result<T>): string => { if (r.ok) throw new Error("expected a refusal"); return r.error; };

const PNG = (size = 64) => { const b = new Uint8Array(size); b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]); for (let i = 8; i < size; i++) b[i] = i % 251; return b; };
const JPEG = () => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5]);
const WEBP = () => new Uint8Array([0x52, 0x49, 0x46, 0x46, 9, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 1, 2]);
const HTML = () => new TextEncoder().encode("<html><script>alert(1)</script></html>");

const AD_INPUT = (assetId: string) => ({
  modelType: "ad_test" as const,
  brief: "We sell an AI receptionist that answers missed calls for dental clinics and books appointments.",
  audience: { description: "Owners and office managers of independent dental clinics", jobTitles: ["Practice owner"] },
  inputs: { goal: "sign_ups", ads: [{ id: "a1", name: "Text ad", format: "text", headline: "Never miss a call" }, { id: "a2", name: "Image ad", format: "image", imageAssetId: assetId }] },
});

let owner: Actor, cmo: Actor, rep: Actor, other: Actor;
async function business(label: string) {
  const id = await makeTenant(`${label} ${randomUUID().slice(0, 4)}`);
  await db("insert into billing.accounts(tenant_id) values ($1)", [id]);
  return id;
}

beforeAll(async () => {
  const t = await business("Ads Co"), o = await business("Other Co");
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  cmo = { userId: await makeUser(t, "marketing_lead"), tenantId: t, role: "marketing_lead" };
  rep = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  other = { userId: await makeUser(o, "owner"), tenantId: o, role: "owner" };
  await acceptDisclaimer(owner, cmo, other);
});
afterEach(() => { delete (globalThis as { __adImagesBucket?: unknown }).__adImagesBucket; });

describe("sniffImage", () => {
  it("knows PNG, JPEG and WebP by their first bytes, nothing else", () => {
    expect(sniffImage(PNG())).toBe("image/png");
    expect(sniffImage(JPEG())).toBe("image/jpeg");
    expect(sniffImage(WEBP())).toBe("image/webp");
    expect(sniffImage(HTML())).toBeNull();
    expect(sniffImage(new Uint8Array([0x47, 0x49, 0x46, 0x38]))).toBeNull(); // GIF
    expect(sniffImage(new Uint8Array())).toBeNull();
  });
});

describe("uploadAdImage", () => {
  it("owner uploads a PNG and gets an asset id; a CMO can too", async () => {
    const a = ok(await Research.uploadAdImage(owner, meta, { bytes: PNG() }));
    expect(a).toMatchObject({ mime: "image/png", bytes: 64 });
    expect(ok(await Research.uploadAdImage(cmo, meta, { bytes: JPEG() })).mime).toBe("image/jpeg");
  });

  it("salesperson is refused", async () => {
    await expect(Research.uploadAdImage(rep, meta, { bytes: PNG() })).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("HTML renamed .png is refused, whatever it claims to be", async () => {
    expect(err(await Research.uploadAdImage(owner, meta, { bytes: HTML() }))).toMatch(/PNG, JPEG or WebP/);
  });

  it("1.5 MB + 1 byte refused; exactly 1.5 MB accepted", async () => {
    expect(MAX_IMAGE_BYTES).toBe(1_572_864);
    expect(err(await Research.uploadAdImage(owner, meta, { bytes: PNG(MAX_IMAGE_BYTES + 1) }))).toMatch(/1\.5 MB/);
    expect(ok(await Research.uploadAdImage(owner, meta, { bytes: PNG(MAX_IMAGE_BYTES) })).bytes).toBe(MAX_IMAGE_BYTES);
  });

  it("when image storage isn't set up on the server, says so plainly instead of failing with a blank error", async () => {
    const t = await business("Unset Co");
    const fresh: Actor = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
    await acceptDisclaimer(fresh);
    const saved = process.env.RECORDINGS_ENCRYPTION_KEY;
    delete process.env.RECORDINGS_ENCRYPTION_KEY;
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const msg = err(await Research.uploadAdImage(fresh, meta, { bytes: PNG() }));
      expect(msg).toMatch(/aren’t switched on/);
      expect(msg).not.toMatch(/RECORDINGS|ENCRYPTION|key/i); // no setting names shown to a business
      expect(logged.mock.calls.flat().join(" ")).toMatch(/RECORDINGS_ENCRYPTION_KEY/); // the operator sees why in the logs
      const n = await db<{ n: number }>("select count(*)::int n from research.ad_assets where tenant_id = $1", [t]);
      expect(n[0].n).toBe(0); // nothing half-saved
    } finally { process.env.RECORDINGS_ENCRYPTION_KEY = saved; logged.mockRestore(); }
  });

  it("refuses once the business has used its image storage", async () => {
    const t = await business("Full Co");
    const full: Actor = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
    await db(`insert into research.ad_assets(tenant_id, created_by, sha256, mime, bytes, storage) select $1, $2, repeat('a', 64), 'image/png', 1572864, 'r2'
      from generate_series(1, $3::int)`, [t, full.userId, Math.ceil(BUSINESS_IMAGE_QUOTA / 1_572_864)]);
    expect(err(await Research.uploadAdImage(full, meta, { bytes: PNG() }))).toMatch(/storage/);
  });

  it("stores the image encrypted, never the plain bytes, and reads it back for its own business only", async () => {
    const png = PNG(200);
    const { assetId } = ok(await Research.uploadAdImage(owner, meta, { bytes: png }));
    const [row] = await db<{ ciphertext: Buffer; storage: string }>("select ciphertext, storage from research.ad_assets where id = $1", [assetId]);
    expect(row.storage).toBe("db");
    expect(Buffer.from(row.ciphertext).includes(Buffer.from(png.subarray(8, 40)))).toBe(false);
    const mine = await withSystem(owner.tenantId!, (q) => readAdImage(q, owner.tenantId!, assetId));
    expect(Buffer.compare(mine!.bytes, Buffer.from(png))).toBe(0);
    expect(mine!.mime).toBe("image/png");
    expect(await withSystem(other.tenantId!, (q) => readAdImage(q, other.tenantId!, assetId))).toBeNull();
    // Even naming the right business doesn't help from inside another business's context.
    expect(await withSystem(other.tenantId!, (q) => readAdImage(q, owner.tenantId!, assetId))).toBeNull();
  });

  it("uses the R2 bucket when it is bound, still encrypted", async () => {
    const objects = new Map<string, Uint8Array>();
    (globalThis as { __adImagesBucket?: unknown }).__adImagesBucket = {
      put: async (k: string, v: Uint8Array) => { objects.set(k, new Uint8Array(v)); },
      get: async (k: string) => (objects.has(k) ? { arrayBuffer: async () => objects.get(k)!.slice().buffer } : null),
      delete: async (k: string) => { objects.delete(k); },
    };
    const png = PNG(300);
    const { assetId } = ok(await Research.uploadAdImage(owner, meta, { bytes: png }));
    const key = `research/${owner.tenantId}/${assetId}`;
    expect(objects.has(key)).toBe(true);
    expect(Buffer.from(objects.get(key)!).includes(Buffer.from(png.subarray(8, 40)))).toBe(false);
    const [row] = await db<{ ciphertext: Buffer | null; storage: string }>("select ciphertext, storage from research.ad_assets where id = $1", [assetId]);
    expect(row).toEqual({ ciphertext: null, storage: "r2" });
    const back = await withSystem(owner.tenantId!, (q) => readAdImage(q, owner.tenantId!, assetId));
    expect(Buffer.compare(back!.bytes, Buffer.from(png))).toBe(0);
  });

  it("audit entry research.ad_asset_uploaded has no bytes or file name", async () => {
    const { assetId } = ok(await Research.uploadAdImage(owner, meta, { bytes: PNG() }));
    const [a] = await db<{ metadata: Record<string, unknown> }>("select metadata from platform.audit_log where action = 'research.ad_asset_uploaded' and target_id = $1", [assetId]);
    expect(a.metadata).toEqual({ mime: "image/png", bytes: 64 });
  });
});

describe("Ad test experiments and images", () => {
  it("creates an Ad test that uses the business's own image", async () => {
    const { assetId } = ok(await Research.uploadAdImage(owner, meta, { bytes: PNG() }));
    expect(ok(await Research.createExperiment(owner, meta, AD_INPUT(assetId) as never)).experimentId).toBeTruthy();
  });

  it("refuses another business's image id, and an id that doesn't exist", async () => {
    const { assetId } = ok(await Research.uploadAdImage(other, meta, { bytes: PNG() }));
    expect(err(await Research.createExperiment(owner, meta, AD_INPUT(assetId) as never))).toBe("One of the images isn’t available. Upload it again.");
    expect(err(await Research.createExperiment(owner, meta, AD_INPUT(randomUUID()) as never))).toBe("One of the images isn’t available. Upload it again.");
  });
});

describe("Ad test end to end on the demo engine", () => {
  it("prepares a focus group, shows the cost before running, runs in the background and stores a valid Ad test result", async () => {
    const { setJobTimingForTests, setJobTenantsForTests, runResearchJobs } = Research;
    const { setEngineForTests } = await import("@/products/prove/research/engine");
    const { mockEngine } = await import("@/products/prove/research/adapters/mock");
    const { setEvidenceSourcesForTests } = await import("@/products/prove/research/evidence");
    const clock = { t: Date.now() };
    const plans: Research.RunPlan[] = [];
    const base = mockEngine({ now: () => clock.t });
    setEngineForTests({ ...base, createExperiment: async (p) => { plans.push(structuredClone(p)); return base.createExperiment(p); } });
    setEvidenceSourcesForTests([{ key: "market", gather: async () => [{ source: "market", kind: "web", title: "Dental front desks", url: "https://market.example/d", snippet: "Calls go unanswered at lunch.", publishedAt: "2026-09-01" }] }]);
    setJobTimingForTests({ pollMs: 0, retryMs: 0 });
    setJobTenantsForTests([owner.tenantId!]);
    await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, 100000, 'Test credits', 'opening')", [owner.tenantId]);
    const jobs = async () => { for (let i = 0; i < 10; i++) { const r = await runResearchJobs(20); clock.t += 60_000; if (!r.done && !r.failed) break; } };
    try {
      const { assetId } = ok(await Research.uploadAdImage(owner, meta, { bytes: PNG() }));
      const id = ok(await Research.createExperiment(owner, meta, AD_INPUT(assetId) as never)).experimentId;
      // Nothing runs before the focus group is approved and the cost accepted.
      expect(err(await Research.run(owner, meta, id))).toMatch(/Prepare the experiment/);
      ok(await Research.prepare(owner, meta, id));
      await jobs();
      const group = ok(await Research.focusGroupFor(owner, id));
      expect(group.personas.length).toBe(20);
      expect(group.limits).toMatchObject({ min: 10, max: 50 });
      ok(await Research.approveFocusGroup(owner, meta, id));
      const est = await Research.estimateCost(owner, id);
      expect(est.ok && est.message).toMatch(/^Up to \d+ credits$/);
      const estimate = ok(est);
      expect(err(await Research.run(owner, meta, id))).toMatch(new RegExp(`up to ${estimate.credits} credits`));
      ok(await Research.run(owner, meta, id, { acceptedEstimateId: estimate.estimateId }));
      await jobs();
      clock.t += 300_000;
      await jobs();
      // The engine got the approved personas by key and the accepted token cap.
      expect(plans).toHaveLength(1);
      expect(plans[0].focusGroup.personas.map((p) => p.key)).toEqual(Array.from({ length: 20 }, (_, i) => `P${String(i + 1).padStart(2, "0")}`));
      expect(plans[0].limits.maxTokens).toBeGreaterThan(0);
      const res = ok(await Research.getResults(owner, id));
      expect(res.adTest?.ads.map((a) => a.adId).sort()).toEqual(["a1", "a2"]);
      expect(res.runMetadata.modelType).toBe("ad_test");
      const t = ok(await Research.transcriptFor(owner, id));
      expect(t.stages.map((s) => s.stage)).toEqual(["individual_evaluation", "group_discussion", "adversarial_review", "interviews", "synthesising"]);
    } finally { setEngineForTests(null); setEvidenceSourcesForTests(null); setJobTimingForTests(null); setJobTenantsForTests(null); }
  });
});
