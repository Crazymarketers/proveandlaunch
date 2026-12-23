import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import * as Console from "@/products/prove/research/console";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/**
 * Multimodal step 6, the super admin console's "Seeing and listening": the media service's health, files looked at,
 * refused (by reason) and waiting, minutes watched and heard, AI use and storage, per business. Counts only.
 */
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const SHA = "a".repeat(64);
let t1: string, t2: string, owner: Actor, admin: Actor;

async function asset(t: string, user: string, o: { kind?: string; mime?: string; bytes?: number; status?: string; refusal?: string; purpose?: string; seconds?: number; tokens?: number }) {
  const id = (await db<{ id: string }>(`insert into research.media_assets(tenant_id, created_by, kind, mime, bytes, parts, storage, purpose, status, sha256, refusal)
    values ($1, $2, $3, $4, $5, 1, 'db', $6, $7, $8, $9) returning id`, [t, user, o.kind ?? "video", o.mime ?? "video/mp4", o.bytes ?? 1000, o.purpose ?? "research", o.status ?? "ready",
    (o.status ?? "ready") === "uploading" ? null : SHA, o.refusal ?? null]))[0].id;
  if ((o.status ?? "ready") === "ready") await db(`insert into research.creative_evidence(asset_id, tenant_id, record_ciphertext, duration_ms, coverage, tokens) values ($1, $2, 'x', $3, 'complete', $4)`,
    [id, t, (o.seconds ?? 0) * 1000, o.tokens ?? 0]);
  return id;
}

beforeAll(async () => {
  t1 = await makeTenant(`Clinic A ${randomUUID().slice(0, 4)}`);
  t2 = await makeTenant(`Clinic B ${randomUUID().slice(0, 4)}`);
  const u1 = await makeUser(t1, "owner"), u2 = await makeUser(t2, "owner");
  owner = { userId: u1, tenantId: t1, role: "owner" };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  await asset(t1, u1, { seconds: 90, tokens: 5000, bytes: 3_000_000 });
  await asset(t1, u1, { kind: "audio", mime: "audio/mpeg", seconds: 30, tokens: 1000, bytes: 500_000 });
  await asset(t1, u1, { status: "refused", refusal: "This file was flagged by our virus scan and has not been used." });
  await asset(t2, u2, { status: "checking" });
  await asset(t2, u2, { kind: "audio", mime: "audio/ogg", purpose: "voice", status: "uploaded", bytes: 200_000 });
  await db("insert into research.briefs(tenant_id, created_by, description, status, tokens, suggested_at) values ($1, $2, 'We sell an AI receptionist', 'ready', 2500, now())", [t2, u2]);
});
afterEach(() => Console.setHealthFetchForTests(null));

describe("Seeing and listening (console)", () => {
  it("only the super admin can read it", async () => {
    await expect(Console.seeingAndListening(owner, {})).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("shows the media service's health, and the totals and per-business rows for this month", async () => {
    process.env.RESEARCH_MEDIA_URL = "http://127.0.0.1:8106";
    Console.setHealthFetchForTests(async () => new Response("{}", { status: 200 }));
    const s = await Console.seeingAndListening(admin, {});
    expect(s.health.state).toBe("ok");
    const a = s.businesses.find((b) => b.tenantId === t1)!, b = s.businesses.find((x) => x.tenantId === t2)!;
    expect(a).toMatchObject({ ready: 2, refused: 1, waiting: 0, minutes: 2, tokens: 6000 });
    expect(a.storageBytes).toBeGreaterThanOrEqual(3_500_000);
    expect(b).toMatchObject({ ready: 0, waiting: 1, voice: 1, briefs: 1, tokens: 2500 });
    expect(s.refusedBy.virus).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(s)).not.toContain("AI receptionist"); // counts only, never what a business wrote
  });

  it("says how to connect it when the media service address isn't set", async () => {
    delete process.env.RESEARCH_MEDIA_URL;
    expect((await Console.seeingAndListening(admin, {})).health).toMatchObject({ state: "not_connected" });
  });
});
