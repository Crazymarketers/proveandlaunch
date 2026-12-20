import "server-only";
import { z } from "zod";
import type { Actor } from "@/modules/identity/permissions";
import { audit } from "@/shared/security/audit";
import { asPlatform } from "./access";
import type { Meta, Result } from "./index";

/**
 * The super admin's queue and connection controls across every business (owner, 20 Dec 2026: "the super admin should
 * have routing option, queuing option, every option that a super admin should have, both for SMPP and HTTP").
 *
 * Kept apart from index.ts because each of these works on many businesses at once and is platform only
 * (platform.sms.manage). Campaign rows sit behind the support gate, so the campaign list and the speed ceiling go
 * through definer functions that return no text and no numbers (migration 0091). API keys and webhook settings are
 * business configuration the platform may already read; a key's secret is never returned, only its prefix, and a
 * webhook only by its host.
 */

const uuid = z.string().uuid();
const fail = (error: string, field?: string): { ok: false; error: string; field?: string } => ({ ok: false, error, ...(field ? { field } : {}) });
const meta4 = (m: Meta) => ({ ip: m.ip.slice(0, 100), userAgent: m.userAgent.slice(0, 400) });

// ---------- Queues ----------

/** A campaign that is sending or paused, as the console's queue screen lists it. */
export type PlatformCampaign = {
  id: string; tenantId: string; name: string; sender: string; class: string; department: string; status: "running" | "paused";
  statusReason: string | null; perMinute: number; capPerMinute: number | null; recipients: number; accepted: number; refused: number;
  startedAt: Date | null;
};

/** Every campaign sending or paused (at most 200), paused first. Business names come from the page. */
export function platformCampaigns(actor: Actor, tenantId?: string): Promise<PlatformCampaign[]> {
  return asPlatform(actor, async (q) => (await q.query<{ id: string; tenant_id: string; name: string; sender: string; class: string; department: string;
    status: "running" | "paused"; status_reason: string | null; per_minute: number; platform_cap_per_minute: number | null; recipients: number;
    accepted: number; refused: number; started_at: Date | null }>(
    "select * from messaging.platform_campaigns($1)", [tenantId && uuid.safeParse(tenantId).success ? tenantId : null])).rows.map((r) => ({
    id: r.id, tenantId: r.tenant_id, name: r.name, sender: r.sender, class: r.class, department: r.department, status: r.status,
    statusReason: r.status_reason, perMinute: r.per_minute, capPerMinute: r.platform_cap_per_minute, recipients: r.recipients,
    accepted: r.accepted, refused: r.refused, startedAt: r.started_at })));
}

const Cap = z.object({
  campaignId: uuid,
  // Null lifts the ceiling. 60,000 a minute is the gateway's top speed for one campaign.
  cap: z.number().int().min(1, "Use 1 to 60,000 a minute, or lift the ceiling.").max(60_000, "Use 1 to 60,000 a minute, or lift the ceiling.").nullable(),
  reason: z.string().trim().min(1, "Say why, so the business can be told.").max(300),
}).strict();

/** Slows one campaign down (or lifts the ceiling) without stopping it, for example while a network is struggling. */
export function setCampaignCap(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asPlatform(actor, async (q) => {
    const p = Cap.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the speed.", p.error.issues[0]?.path.join("."));
    const t = (await q.query<{ t: string | null }>("select messaging.platform_set_campaign_cap($1, $2) t", [p.data.campaignId, p.data.cap])).rows[0].t;
    if (!t) return fail("That campaign wasn't found or has finished. Refresh to see the queue.");
    await audit(q, { tenantId: t, action: "sms.campaign_cap_set", targetType: "sms_campaign", targetId: p.data.campaignId, reason: p.data.reason,
      ...meta4(meta), metadata: { cap: p.data.cap } });
    return { ok: true, message: p.data.cap ? `Ceiling set: at most ${p.data.cap.toLocaleString("en-GB")} a minute.` : "Ceiling lifted.", data: undefined };
  });
}

/** One business's campaign limits, or the platform defaults when none are set (messaging.campaign_limit). */
export type BusinessLimits = { tenantId: string; perMinute: number; maxRunning: number; maxDrafts: number; maxWaiting: number; custom: boolean };

/** The defaults every business gets until the super admin sets its own (kept in step with messaging.campaign_limit). */
export const DEFAULT_LIMITS = { perMinute: 6000, maxRunning: 5, maxDrafts: 20, maxWaiting: 2_000_000 } as const;

/** The limits of each listed business (the page passes the businesses with SMS on). */
export function listCampaignLimits(actor: Actor, tenantIds: string[]): Promise<BusinessLimits[]> {
  return asPlatform(actor, async (q) => {
    const rows = (await q.query<{ tenant_id: string; per_minute: number; max_running: number; max_drafts: number; max_waiting: number }>(
      "select tenant_id::text, per_minute, max_running, max_drafts, max_waiting from messaging.campaign_limits where tenant_id = any($1::uuid[])",
      [tenantIds.filter((t) => uuid.safeParse(t).success)])).rows;
    const set = new Map(rows.map((r) => [r.tenant_id, r]));
    return tenantIds.map((id) => {
      const r = set.get(id);
      return r ? { tenantId: id, perMinute: r.per_minute, maxRunning: r.max_running, maxDrafts: r.max_drafts, maxWaiting: r.max_waiting, custom: true }
        : { tenantId: id, ...DEFAULT_LIMITS, custom: false };
    });
  });
}

// ---------- HTTP API keys and webhooks across every business ----------

/** An API key as the console sees it: never the secret or its hash. */
export type PlatformApiKey = { id: string; tenantId: string; prefix: string; mode: string; label: string; allowedCidrs: string[]; tps: number;
  classes: string[]; status: string; createdAt: Date; lastUsedAt: Date | null };

/** Every API key (at most 500), active first, newest first. */
export function listAllApiKeys(actor: Actor, tenantId?: string): Promise<PlatformApiKey[]> {
  return asPlatform(actor, async (q) => (await q.query<{ id: string; tenant_id: string; prefix: string; mode: string; label: string; allowed_cidrs: string[];
    tps: number; classes: string[]; status: string; created_at: Date; last_used_at: Date | null }>(
    `select id::text, tenant_id::text, prefix, mode, label, allowed_cidrs, tps, classes, status, created_at, last_used_at from messaging.api_keys
      where ($1::uuid is null or tenant_id = $1) order by status = 'active' desc, created_at desc limit 500`,
    [tenantId && uuid.safeParse(tenantId).success ? tenantId : null])).rows.map((r) => ({
    id: r.id, tenantId: r.tenant_id, prefix: r.prefix, mode: r.mode, label: r.label, allowedCidrs: r.allowed_cidrs, tps: r.tps,
    classes: r.classes, status: r.status, createdAt: r.created_at, lastUsedAt: r.last_used_at })));
}

const KeyChange = z.discriminatedUnion("action", [
  z.object({ action: z.literal("revoke"), keyId: uuid, reason: z.string().trim().min(1, "Say why, so the business can be told.").max(300) }).strict(),
  z.object({ action: z.literal("limits"), keyId: uuid, reason: z.string().trim().min(1, "Say why the limits change.").max(300),
    tps: z.number().int().min(1, "Use 1 to 1,000 messages a second.").max(1000, "Use 1 to 1,000 messages a second."),
    // OTP and transactional skip the promotional-hours and DND rules, so only the platform may allow them (finding S-052).
    classes: z.array(z.enum(["otp", "transactional", "marketing"])).min(1, "Allow at least one kind of message.") }).strict(),
]);

/** Revokes any business's key at once (abuse, a leaked key), or sets its speed and the kinds of message it may send. */
export function changeApiKey(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asPlatform(actor, async (q) => {
    const p = KeyChange.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the details.", p.error.issues[0]?.path.join("."));
    const before = (await q.query<{ tenant_id: string; prefix: string; status: string; tps: number; classes: string[] }>(
      "select tenant_id::text, prefix, status, tps, classes from messaging.api_keys where id = $1 for update", [p.data.keyId])).rows[0];
    if (!before) return fail("That key wasn't found.");
    if (before.status === "revoked") return fail("That key is already revoked. The business can make a new one.");
    if (p.data.action === "revoke") {
      await q.query("update messaging.api_keys set status = 'revoked' where id = $1", [p.data.keyId]);
      await audit(q, { tenantId: before.tenant_id, action: "sms.api_key_revoked_platform", targetType: "api_key", targetId: p.data.keyId, reason: p.data.reason,
        ...meta4(meta), metadata: { prefix: before.prefix } });
      return { ok: true, message: "Key revoked. Requests using it are refused from now on.", data: undefined };
    }
    await q.query("update messaging.api_keys set tps = $2, classes = $3 where id = $1", [p.data.keyId, p.data.tps, p.data.classes]);
    await audit(q, { tenantId: before.tenant_id, action: "sms.api_key_limits_set", targetType: "api_key", targetId: p.data.keyId, reason: p.data.reason,
      ...meta4(meta), metadata: { prefix: before.prefix, was: { tps: before.tps, classes: before.classes }, now: { tps: p.data.tps, classes: p.data.classes } } });
    return { ok: true, message: "Key limits saved. The gateway uses them on the next request.", data: undefined };
  });
}

/** Where a business's delivery reports go: the host only (the path can carry the business's own tokens). */
export type PlatformWebhook = { tenantId: string; host: string | null; secretVersion: number; updatedAt: Date };

/** Every business's webhook setting (at most 500). */
export function listAllWebhooks(actor: Actor): Promise<PlatformWebhook[]> {
  return asPlatform(actor, async (q) => (await q.query<{ tenant_id: string; url: string | null; secret_version: number; updated_at: Date }>(
    "select tenant_id::text, url, secret_version, updated_at from messaging.webhook_settings order by updated_at desc limit 500")).rows.map((r) => {
    let host: string | null = null;
    try { host = r.url ? new URL(r.url).host : null; } catch { host = null; }
    return { tenantId: r.tenant_id, host, secretVersion: r.secret_version, updatedAt: r.updated_at };
  }));
}
