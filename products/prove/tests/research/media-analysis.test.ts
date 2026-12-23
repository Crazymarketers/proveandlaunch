import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import * as Research from "@/products/prove/research";
import { PART_BYTES } from "@/products/prove/research/media/formats";
import { setMediaServiceForTests, evidenceForEngine } from "@/products/prove/research/media/analysis";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withSystem } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/**
 * The scheduled job that sends finished uploads to the media service and stores what comes back. The media service is
 * faked with its real HTTP contract: unstarted run, parts in order, start, poll.
 */

const meta = { ip: "203.0.113.7", userAgent: "vitest" };
const TOKEN = "media-test-token-0123456789abcdef0123456789";
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ok = <T>(r: Research.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const err = <T>(r: Research.Result<T>): string => { if (r.ok) throw new Error("expected a refusal"); return r.error; };
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const MP4 = (size: number) => { const b = new Uint8Array(size).fill(9); b.set([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]); return b; };
const JPEG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).toString("base64");

type FakeRun = { id: string; tenant: string; inputs: Record<string, unknown>; received: number; parts: number[]; status: string; polls: number; llm: unknown };
function fakeMedia(result: (r: FakeRun) => unknown, opts: { busy?: boolean; failStatus?: string } = {}) {
  const runs = new Map<string, FakeRun>();
  const calls: string[] = [];
  const f = (async (url: string | URL, init: RequestInit = {}) => {
    const u = new URL(String(url));
    const h = new Headers(init.headers);
    calls.push(`${init.method} ${u.pathname}`);
    if (h.get("authorization") !== `Bearer ${TOKEN}`) return new Response("{}", { status: 401 });
    if (init.method === "POST" && u.pathname === "/runs") {
      if (opts.busy) return new Response(JSON.stringify({ error: "busy" }), { status: 429 });
      const b = JSON.parse(String(init.body));
      const id = randomUUID();
      runs.set(id, { id, tenant: b.tenant_id, inputs: b.inputs, received: 0, parts: [], status: "created", polls: 0, llm: b.llm });
      expect(b.start).toBe(false);
      return new Response(JSON.stringify({ run_id: id, status: "created" }), { status: 202 });
    }
    const m = u.pathname.match(/^\/runs\/([^/]+)(?:\/(start|media\/parts\/(\d+)))?$/);
    const run = m && runs.get(m[1]);
    if (!run || h.get("x-tenant-id") !== run.tenant) return new Response("{}", { status: 404 });
    if (m![3] !== undefined) {
      const body = new Uint8Array(await new Response(init.body as BodyInit).arrayBuffer());
      run.parts.push(Number(m![3])); run.received += body.length;
      return new Response(JSON.stringify({ n: Number(m![3]) }), { status: 201 });
    }
    if (m![2] === "start") { run.status = "running"; return new Response(JSON.stringify({ status: "running" }), { status: 202 }); }
    run.polls++;
    if (run.polls >= 2 && run.status === "running") run.status = opts.failStatus ?? "succeeded";
    return new Response(JSON.stringify({ run_id: run.id, status: run.status, phase: "looking", result: run.status === "succeeded" ? result(run) : null,
      usage: { prompt_tokens: 3000, completion_tokens: 400, total_tokens: 3400 } }), { status: 200 });
  }) as typeof fetch;
  return { fetch: f, runs, calls };
}

const READY = (r: FakeRun) => ({
  status: "ready", kind: "video", mime: "video/mp4", bytes: r.received, quality: "standard", duration_seconds: 8.04, width: 640, height: 360, aspect: "landscape", fps: 25,
  has_audio: true, subtitle_tracks: 0, container: "mov,mp4", scene_cuts: [3, 6],
  frames: [{ t: 0, why: "hook", jpeg: JPEG_B64, seen: { t: 0, text_on_screen: ["<script>alert(1)</script>Save 20%"], people: "", objects: [], product_visible: false, brand_visible: false, cta_visible: false, price_or_offer: [], phone_legibility: "good", interpreted: [] } },
    { t: 7.75, why: "end", jpeg: "not-a-jpeg", seen: { t: 7.75, text_on_screen: ["Book now"], people: "", objects: [], product_visible: false, brand_visible: true, cta_visible: true, price_or_offer: [], phone_legibility: "good", interpreted: [] } }],
  storyboard: JPEG_B64, composition: "Flat colour.", could_not_read: [],
  transcript: { language: "en", language_confidence: 0.98, segments: [{ from: 0.5, to: 4.5, text: "Save 20% on your first month", confidence: 0.9 }] },
  sound: { seconds: 8, loudness_lufs: -18.2, loudness_range_lu: 3, true_peak_dbfs: -1, clipped_share: 0, silences: [{ from: 5, to: 8 }], speech_share: 0.5, words_per_minute: 90 },
  timeline: [{ t: 0, type: "frame", frame: 0 }], flags: [{ code: "number_mismatch", severity: "high", from: 0.5, to: 4.5, range: "0:00–0:04", message: "The voice says 20% but the screen shows 15%.", frames: [0], lines: [0] }],
  limitations: [], coverage: "complete", analysed_by: { scanner: "clamav", transcriber: "faster-whisper", vision_model: "gpt-x", frames_max: 12, frame_width: 768, observe_mode: "storyboard" },
  source_url: "https://example.com/should-not-be-kept",
});

let owner: Actor, member: Actor, rep: Actor, other: Actor;
beforeAll(async () => {
  const t = await makeTenant(`Analyse Co ${randomUUID().slice(0, 4)}`), o = await makeTenant(`Other An ${randomUUID().slice(0, 4)}`);
  await db("insert into billing.accounts(tenant_id) values ($1), ($2)", [t, o]);
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  member = { userId: await makeUser(t, "marketing_member"), tenantId: t, role: "marketing_member" };
  rep = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  other = { userId: await makeUser(o, "owner"), tenantId: o, role: "owner" };
  // runMediaJobs takes any business's waiting files, oldest first: files other test files left waiting would be picked
  // before this file's own. Set them aside so these tests only see their own.
  await db("update research.media_assets set status = 'refused', refusal = 'Set aside by the media job tests' where status in ('uploaded','checking') and not (tenant_id = any($1))", [[t, o]]);
});
afterEach(async () => {
  setMediaServiceForTests(null);
  await db("delete from research.media_assets where tenant_id = any($1)", [[owner.tenantId, other.tenantId]]);
});

async function upload(actor: Actor, file: Uint8Array) {
  const s = ok(await Research.startMediaUpload(actor, meta, { kind: "video", bytes: file.length, head: file.subarray(0, 64) }));
  for (let n = 0; n < s.parts; n++) { const p = file.subarray(n * PART_BYTES, (n + 1) * PART_BYTES); ok(await Research.putMediaPart(actor, meta, { assetId: s.assetId, n, bytes: p, sha256: sha(p) })); }
  return ok(await Research.completeMediaUpload(actor, meta, { assetId: s.assetId }));
}
const tick = async (n = 1) => { for (let i = 0; i < n; i++) { await asOwner("update research.media_assets set next_check_at = now() - interval '1 second' where status in ('uploaded','checking')"); await Research.runMediaJobs(10); } };
const llm = async () => ({ base_url: "https://api.example.com/v1", api_key: "sk-test-0123456789abcdef", model: "gpt-x", embedding_model: "" });

describe("runMediaJobs", () => {
  it("sends the file in parts to an unstarted run, starts it, polls, and stores the evidence encrypted", async () => {
    const svc = fakeMedia(READY);
    setMediaServiceForTests({ fetch: svc.fetch, url: "http://media", token: TOKEN, llm });
    const file = MP4(PART_BYTES + 1234);
    const a = await upload(owner, file);
    await tick();
    const run = [...svc.runs.values()][0];
    expect(run.inputs).toEqual({ kind: "video", mime: "video/mp4", bytes: file.length, quality: "standard" });
    expect(run.parts).toEqual([0, 1]);
    expect(run.received).toBe(file.length);
    expect(run.tenant).toBe(owner.tenantId);
    expect(run.llm).toMatchObject({ model: "gpt-x" });
    expect((await db<{ status: string }>("select status from research.media_assets where id = $1", [a.assetId]))[0].status).toBe("checking");
    await tick(2);
    const [row] = await db<{ status: string; record_ciphertext: string; duration_ms: number; frames: number; coverage: string; flags: number; tokens: number }>(
      "select a.status, e.record_ciphertext, e.duration_ms, e.frames, e.coverage, e.flags, e.tokens from research.media_assets a join research.creative_evidence e on e.asset_id = a.id where a.id = $1", [a.assetId]);
    expect(row).toMatchObject({ status: "ready", duration_ms: 8040, frames: 2, coverage: "complete", flags: 1, tokens: 3400 });
    expect(row.record_ciphertext).not.toContain("Save 20%");
  });

  it("checks the service's answer: markup stripped, bad pictures dropped, links not kept", async () => {
    const svc = fakeMedia(READY);
    setMediaServiceForTests({ fetch: svc.fetch, url: "http://media", token: TOKEN, llm });
    const a = await upload(owner, MP4(500));
    await tick(3);
    const ev = ok(await Research.mediaEvidenceFor(member, a.assetId));
    expect(ev.frames[0].seen?.textOnScreen).toEqual(["alert(1)Save 20%"]);
    expect(ev.frames[1].jpeg).toBeNull();
    expect(ev.frames[0].jpeg).toBe(JPEG_B64);
    expect(JSON.stringify(ev)).not.toContain("example.com");
    expect(ev.flags[0]).toMatchObject({ code: "number_mismatch", range: "0:00–0:04" });
    expect(ev.analysedBy).not.toHaveProperty("vision_model"); // provider and model names are console-only
    const internal = await withSystem(owner.tenantId!, (q) => evidenceForEngine(q, owner.tenantId!, a.assetId));
    expect(internal?.transcript?.segments[0].text).toBe("Save 20% on your first month");
  });

  it("a refused file gets our own message by reason, never the service's text", async () => {
    const svc = fakeMedia(() => ({ status: "refused", reason: "virus", message: "<b>click http://evil.example</b>" }));
    setMediaServiceForTests({ fetch: svc.fetch, url: "http://media", token: TOKEN, llm });
    const a = await upload(owner, MP4(500));
    await tick(3);
    const [row] = await db<{ status: string; refusal: string }>("select status, refusal from research.media_assets where id = $1", [a.assetId]);
    expect(row).toEqual({ status: "refused", refusal: "This file was flagged by our virus scan and has not been used." });
    expect(err(await Research.mediaEvidenceFor(owner, a.assetId))).toMatch(/flagged/);
  });

  it("retries later when the service is busy, and gives up after repeated failures", async () => {
    setMediaServiceForTests({ fetch: fakeMedia(READY, { busy: true }).fetch, url: "http://media", token: TOKEN, llm });
    const a = await upload(owner, MP4(500));
    await tick();
    const [r1] = await db<{ status: string; attempts: number }>("select status, attempts from research.media_assets where id = $1", [a.assetId]);
    expect(r1).toEqual({ status: "uploaded", attempts: 0 }); // busy is not a failure
    setMediaServiceForTests({ fetch: fakeMedia(READY, { failStatus: "failed" }).fetch, url: "http://media", token: TOKEN, llm });
    await tick(30);
    const [r2] = await db<{ status: string; refusal: string }>("select status, refusal from research.media_assets where id = $1", [a.assetId]);
    expect(r2.status).toBe("refused");
    expect(r2.refusal).toMatch(/couldn.t analyse/);
  });

  it("does nothing when the media service isn't configured, and leaves files waiting", async () => {
    setMediaServiceForTests({ url: "", token: "" });
    const a = await upload(owner, MP4(500));
    expect(await Research.runMediaJobs(10)).toEqual({ started: 0, finished: 0, refused: 0, waiting: 1 });
    expect((await db<{ status: string }>("select status from research.media_assets where id = $1", [a.assetId]))[0].status).toBe("uploaded");
  });
});

describe("mediaEvidenceFor", () => {
  it("only the business's own owners and marketing see the evidence", async () => {
    setMediaServiceForTests({ fetch: fakeMedia(READY).fetch, url: "http://media", token: TOKEN, llm });
    const a = await upload(owner, MP4(500));
    await tick(3);
    await expect(Research.mediaEvidenceFor(rep, a.assetId)).rejects.toBeInstanceOf(ForbiddenError);
    expect(err(await Research.mediaEvidenceFor(other, a.assetId))).toMatch(/isn.t available/);
    expect(await withSystem(other.tenantId!, (q) => evidenceForEngine(q, owner.tenantId!, a.assetId))).toBeNull();
  });

  it("says when a file is still being checked", async () => {
    const a = await upload(owner, MP4(500));
    expect(err(await Research.mediaEvidenceFor(owner, a.assetId))).toMatch(/still being checked/);
  });
});
