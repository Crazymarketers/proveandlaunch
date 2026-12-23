import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import * as Research from "@/products/prove/research";
import { PART_BYTES } from "@/products/prove/research/media/formats";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform } from "@/shared/db/tenant";
import { setMediaServiceForTests } from "@/products/prove/research/media/client";
import { PLATFORM_ACTOR, acceptDisclaimer, asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/**
 * Video and audio ads against the database: an Ad test may only use the business's own files of the right kind, and a
 * run waits until every file has been seen and heard (or says why one was refused).
 */

const meta = { ip: "203.0.113.7", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ok = <T>(r: Research.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const err = <T>(r: Research.Result<T>): string => { if (r.ok) throw new Error("expected a refusal"); return r.error; };
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const MP4 = (size: number) => { const b = new Uint8Array(size).fill(9); b.set([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]); return b; };
const MP3 = (size: number) => { const b = new Uint8Array(size).fill(0x55); b.set([0x49, 0x44, 0x33, 4, 0]); return b; };

async function upload(actor: Actor, kind: "video" | "audio") {
  const file = kind === "video" ? MP4(2000) : MP3(1000);
  const s = ok(await Research.startMediaUpload(actor, meta, { kind, bytes: file.length, head: file.subarray(0, 64) }));
  for (let n = 0; n < s.parts; n++) { const p = file.subarray(n * PART_BYTES, (n + 1) * PART_BYTES); ok(await Research.putMediaPart(actor, meta, { assetId: s.assetId, n, bytes: p, sha256: sha(p) })); }
  ok(await Research.completeMediaUpload(actor, meta, { assetId: s.assetId }));
  return s.assetId;
}

const INPUT = (video: string, audio: string) => ({
  modelType: "ad_test" as const,
  brief: "We sell an AI receptionist that answers missed calls for dental clinics and books appointments.",
  audience: { description: "Owners and office managers of independent dental clinics", jobTitles: ["Practice owner"] },
  inputs: { goal: "sign_ups", ads: [
    { id: "t1", name: "Text ad", format: "text", headline: "Never miss a call" },
    { id: "v1", name: "Video ad", format: "video", mediaAssetId: video },
    { id: "au", name: "Radio spot", format: "audio", mediaAssetId: audio },
  ] },
});

let owner: Actor, other: Actor;
beforeAll(async () => {
  const t = await makeTenant(`Media Ads ${randomUUID().slice(0, 4)}`), o = await makeTenant(`Other Media ${randomUUID().slice(0, 4)}`);
  await db("insert into billing.accounts(tenant_id) values ($1), ($2)", [t, o]);
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  other = { userId: await makeUser(o, "owner"), tenantId: o, role: "owner" };
  await acceptDisclaimer(owner, other);
  // A media service is set up for these tests (it is never reached: files are marked ready by hand).
  setMediaServiceForTests(MEDIA_ON);
});
afterAll(() => setMediaServiceForTests(null));
const MEDIA_ON = { url: "http://media", token: "t".repeat(40), fetch: (() => { throw new Error("media service not expected"); }) as never };

describe("Ad test experiments with video and audio", () => {
  it("uses the business's own files and keeps them 90 more days", async () => {
    const v = await upload(owner, "video"), a = await upload(owner, "audio");
    await asOwner("update research.media_assets set delete_after = now() + interval '1 day' where id = any($1::uuid[])", [[v, a]]);
    expect(ok(await Research.createExperiment(owner, meta, INPUT(v, a) as never)).experimentId).toBeTruthy();
    const rows = await db<{ days: number }>("select extract(day from delete_after - now())::int days from research.media_assets where id = any($1::uuid[])", [[v, a]]);
    expect(rows.every((r) => r.days >= 89)).toBe(true);
  });

  it("refuses another business's file, a missing one and the wrong kind", async () => {
    const v = await upload(owner, "video"), a = await upload(owner, "audio"), theirs = await upload(other, "video");
    expect(err(await Research.createExperiment(owner, meta, INPUT(theirs, a) as never))).toBe("One of the videos isn’t available. Upload it again.");
    expect(err(await Research.createExperiment(owner, meta, INPUT(randomUUID(), a) as never))).toBe("One of the videos isn’t available. Upload it again.");
    expect(err(await Research.createExperiment(owner, meta, INPUT(a, a) as never))).toBe("One of the videos isn’t available. Upload it again.");
    expect(err(await Research.createExperiment(owner, meta, INPUT(v, v) as never))).toBe("One of the sound files isn’t available. Upload it again.");
  });

  it("refuses a file that was already refused", async () => {
    const v = await upload(owner, "video"), a = await upload(owner, "audio");
    await asOwner("update research.media_assets set status = 'refused', refusal = 'This file was flagged by our virus scan and has not been used.' where id = $1", [v]);
    expect(err(await Research.createExperiment(owner, meta, INPUT(v, a) as never))).toBe("One of the videos isn’t available. Upload it again.");
  });
});

describe("running an Ad test with video and audio", () => {
  it("prepares and runs only once every file has been seen and heard, and says why one was refused", async () => {
    const { setJobTimingForTests, setJobTenantsForTests, runResearchJobs } = Research;
    const { setEngineForTests } = await import("@/products/prove/research/engine");
    const { mockEngine } = await import("@/products/prove/research/adapters/mock");
    const { setEvidenceSourcesForTests } = await import("@/products/prove/research/evidence");
    setEngineForTests(mockEngine());
    setEvidenceSourcesForTests([]);
    setJobTimingForTests({ pollMs: 0, retryMs: 0 });
    setJobTenantsForTests([owner.tenantId!]);
    try {
      const v = await upload(owner, "video"), a = await upload(owner, "audio");
      const id = ok(await Research.createExperiment(owner, meta, INPUT(v, a) as never)).experimentId;
      expect(err(await Research.prepare(owner, meta, id))).toMatch(/still looking at and listening/);
      await asOwner("update research.media_assets set status = 'ready' where id = $1", [v]);
      expect(err(await Research.prepare(owner, meta, id))).toMatch(/still looking at and listening/);
      await asOwner("update research.media_assets set status = 'ready' where id = $1", [a]);
      ok(await Research.prepare(owner, meta, id));
      for (let i = 0; i < 5; i++) { const r = await runResearchJobs(20); if (!r.done && !r.failed) break; }
      ok(await Research.approveFocusGroup(owner, meta, id));
      // A file refused or deleted after preparing still stops the run, with the reason.
      await asOwner("update research.media_assets set status = 'refused', refusal = 'That file has no sound.' where id = $1", [a]);
      expect(err(await Research.run(owner, meta, id))).toBe("One of your files couldn’t be used: That file has no sound. Replace it and copy the experiment.");
      await asOwner("update research.media_assets set status = 'ready', refusal = null where id = $1", [a]);
      // Past the media check, the run stops at the cost check as usual.
      expect(err(await Research.run(owner, meta, id))).toMatch(/This run will cost up to \d+ credits/);
      await asOwner("delete from research.media_assets where id = $1", [a]);
      expect(err(await Research.run(owner, meta, id))).toMatch(/has been deleted/);
    } finally { setEngineForTests(null); setEvidenceSourcesForTests(null); setJobTimingForTests(null); setJobTenantsForTests(null); }
  });
});

describe("when nothing can look at files (no media service on this site)", () => {
  it("won't save or run a video or sound ad, and says what to use instead", async () => {
    const v = await upload(owner, "video"), a = await upload(owner, "audio");
    const saved = ok(await Research.createExperiment(owner, meta, INPUT(v, a) as never)).experimentId;
    setMediaServiceForTests({ url: "", token: "" });
    try {
      expect(Research.mediaAnalysisOn()).toBe(false);
      const r = await Research.createExperiment(owner, meta, INPUT(v, a) as never);
      expect(r).toMatchObject({ ok: false, field: "inputs.ads", error: "Video and sound ads can’t be tested yet. Use an image ad or a video script instead." });
      // One saved while files could still be looked at: refused plainly, not "still looking" for ever.
      expect(err(await Research.prepare(owner, meta, saved))).toBe("Video and sound ads can’t be tested yet. Use an image ad or a video script instead.");
      expect(ok(await Research.workspaceLimits(owner)).mediaAnalysis).toBe(false);
      // What's happening says plainly it can't go ahead, and offers to start again from the same brief.
      const act = ok(await Research.experimentActivity(owner, saved));
      expect(act.steps[0]).toMatchObject({ key: "files", state: "failed" });
      expect(act.restart).toBe(true);
      expect(act.next).toMatch(/^Press Start again with this brief/);
      const back = ok(await Research.experimentForEditing(owner, saved));
      expect(back).toMatchObject({ modelType: "ad_test", brief: INPUT(v, a).brief });
      expect(err(await Research.experimentForEditing(other, saved))).toBe("That experiment doesn’t exist.");
      expect(err(await Research.experimentForEditing(owner, "nope"))).toBe("That experiment doesn’t exist.");
    } finally { setMediaServiceForTests(MEDIA_ON); }
    expect(ok(await Research.workspaceLimits(owner)).mediaAnalysis).toBe(true);
    // Out of the way of the media job tests (runMediaJobs takes any business's waiting files).
    await asOwner("update research.media_assets set status = 'refused', refusal = 'test' where id = any($1::uuid[])", [[v, a]]);
  });
});
