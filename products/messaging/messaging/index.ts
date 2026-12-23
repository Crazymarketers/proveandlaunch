/**
 * The SMS gateway's server actions (design: sms/design/admin-controls.md). No screens yet (owner, 13 Dec 2026); the
 * console and the Marketing department will call these. The gateway itself (sms/gateway) never calls this module: it
 * reaches the database only through the messaging.gw_* functions (migration 0085).
 *
 * Rules: every action checks its permission on the server and runs in one transaction with its audit entry; a
 * password or key is shown once and only its hash is stored; a business never sees a partner, a route or a cost.
 */
import "server-only";
import { z } from "zod";
import { can, type Actor } from "@/platform/identity";
import { actingRole, getTenant, getUser, partOn, partsOffFor } from "@/platform/identity";
import { SYSTEM_USER_ID, withPlatform, withSystem, withTenant } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { audit } from "@/shared/security/audit";
import { encryptSecret } from "@/shared/security/crypto";
import { normaliseCidr } from "./cidr";
import { HttpProfile, type HttpProfile as HttpProfileT } from "./http-partners";
import { genericSenderProblem, lookalikeOfProtected } from "./country-rules";
import { featureRefusal } from "./features";
import { asBusiness, asPlatform } from "./access";
import { webhookSecret, webhookUrlProblem } from "./secrets";
import { decryptSmsText, encryptSmsText, normaliseMsisdn, numberPlace, smsParts } from "./text";
import { optedOutPeople, recordOptOut } from "@/platform/privacy";
import { raiseAlert } from "@/platform/admin";
import { alertBigCampaign, noteBigCampaign } from "./notices";
import { SENSITIVE_HIDDEN, sensitiveRefusal } from "./sensitive";
import { allowanceRefusal, resumeRefusal } from "./allowances";

/** What every messaging action returns. */
export type Result<T = undefined> = { ok: true; message: string; data: T } | { ok: false; error: string; field?: string };
/** The caller's IP and user agent, for the audit log. */
export type Meta = { ip: string; userAgent: string };

const fail = (error: string, field?: string): { ok: false; error: string; field?: string } => ({ ok: false, error, ...(field ? { field } : {}) });
const done = <T>(message: string, data: T): Result<T> => ({ ok: true, message, data });
const meta4 = (m: Meta) => ({ ip: m.ip.slice(0, 100), userAgent: m.userAgent.slice(0, 400) });
const uuid = z.string().uuid();
const CLASSES = ["otp", "transactional", "marketing"] as const;

/** Normalises a list of ranges, or names the first bad one. */
function ranges(list: string[]): { ok: true; cidrs: string[] } | { ok: false; bad: string } {
  const out: string[] = [];
  for (const r of list) {
    const n = normaliseCidr(r);
    if (!n) return { ok: false, bad: r };
    if (!out.includes(n)) out.push(n);
  }
  return { ok: true, cidrs: out };
}
const RANGE_HELP = "Use an address like 203.0.113.7 or a range no wider than /8 (IPv4) or /16 (IPv6).";

// ---------- SMPP logins (super admin) ----------

/** An SMPP login as the console and the business see it. Never the password or its hash. */
export type SmppLoginView = { id: string; tenantId: string; systemId: string; label: string; allowedCidrs: string[]; tps: number;
  maxBinds: number; classes: string[]; status: string; createdAt: Date; lastBindAt: Date | null;
  /** The person this sign-in belongs to (0106); null for a business login from before, which stays off. */
  userId: string | null };
const LOGIN_COLS = "id, tenant_id, user_id, system_id, label, allowed_cidrs, tps, max_binds, classes, status, platform_locked, created_at, last_bind_at";
const toLogin = (r: Record<string, unknown>): SmppLoginView => ({ id: r.id as string, tenantId: r.tenant_id as string, systemId: r.system_id as string,
  label: r.label as string, allowedCidrs: r.allowed_cidrs as string[], tps: r.tps as number, maxBinds: r.max_binds as number,
  classes: r.classes as string[], status: (r.user_id && r.platform_locked ? "locked" : r.status) as string, createdAt: r.created_at as Date, lastBindAt: (r.last_bind_at as Date) ?? null,
  userId: (r.user_id as string) ?? null });

// Business SMPP logins are no longer made or given new passwords here (owner, 21 Dec 2026, migration 0106): each
// person signs in with their own SMS username and the SMS password their owner sets (signins.ts). The console still
// tunes a person's sign-in limits below.

const UpdateLogin = z.object({
  loginId: uuid,
  label: z.string().trim().min(1).max(60).optional(),
  allowedCidrs: z.array(z.string().max(60)).max(20).optional(),
  tps: z.number().int().min(1).max(1000).optional(),
  maxBinds: z.number().int().min(1).max(20).optional(),
  classes: z.array(z.enum(CLASSES)).min(1).optional(),
  status: z.enum(["active", "locked", "disabled"]).optional(),
}).strict();

/** Changes a login's addresses, limits, message classes or status (lock or disable it at once). */
export function updateSmppLogin(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ login: SmppLoginView }>> {
  return asPlatform(actor, async (q) => {
    const p = UpdateLogin.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the details and try again.", p.error.issues[0]?.path.join("."));
    let cidrs: string[] | null = null;
    if (p.data.allowedCidrs) {
      const r = ranges(p.data.allowedCidrs);
      if (!r.ok) return fail(`"${r.bad}" isn't an address we can allow. ${RANGE_HELP}`, "allowedCidrs");
      cidrs = r.cidrs;
    }
    const before = (await q.query(`select ${LOGIN_COLS} from messaging.smpp_logins where id = $1 for update`, [p.data.loginId])).rows[0];
    if (!before) return fail("That login wasn't found.");
    // A business login from before 0106 stays off: every send now belongs to a person (S-221).
    if (!before.user_id && p.data.status && p.data.status !== "disabled") return fail("This is an old business login. It stays off: each person now signs in with their own SMS password.", "status");
    // A person's sign-in: its on/off switch and its addresses are the owner's (set_sms_signin_state). The console only
    // locks or unlocks it, in a flag of its own, so neither side can undo the other's decision (S-341).
    if (before.user_id && cidrs) return fail("The business owner sets which addresses a person's SMS sign-in may be used from.", "allowedCidrs");
    const person = Boolean(before.user_id);
    const lock = person && p.data.status ? p.data.status !== "active" : null;
    const row = (await q.query(`update messaging.smpp_logins set label = coalesce($2, label), allowed_cidrs = coalesce($3, allowed_cidrs),
        tps = coalesce($4, tps), max_binds = coalesce($5, max_binds), classes = coalesce($6, classes), status = coalesce($7, status),
        platform_locked = coalesce($8, platform_locked)
      where id = $1 returning ${LOGIN_COLS}`,
      [p.data.loginId, p.data.label ?? null, cidrs, p.data.tps ?? null, p.data.maxBinds ?? null, p.data.classes ?? null,
       person ? null : p.data.status ?? null, lock])).rows[0];
    const changed = Object.keys(p.data).filter((k) => k !== "loginId");
    await audit(q, { tenantId: row.tenant_id, action: "sms.smpp_login_changed", targetType: "smpp_login", targetId: p.data.loginId, ...meta4(meta),
      metadata: { changed, statusBefore: toLogin(before).status, statusAfter: toLogin(row).status,
        ...(cidrs ? { addressesBefore: before.allowed_cidrs, addressesAfter: row.allowed_cidrs } : {}) } });
    return done("Login saved. Open connections pick up the change at their next bind.", { login: toLogin(row) });
  });
}

/** Every SMPP login (console), or one business's (its own SMS set-up page, read-only there). */
export async function listSmppLogins(actor: Actor, tenantId?: string): Promise<SmppLoginView[]> {
  if (actor.role === "super_admin") {
    return asPlatform(actor, async (q) => (await q.query(
      `select ${LOGIN_COLS} from messaging.smpp_logins where ($1::uuid is null or tenant_id = $1) order by created_at desc limit 500`, [tenantId ?? null])).rows.map(toLogin));
  }
  return asBusiness(actor, "sms.manage", async (q) => (await q.query(`select ${LOGIN_COLS} from messaging.smpp_logins order by created_at desc limit 100`)).rows.map(toLogin));
}

// ---------- HTTP API keys (business) ----------

/** An API key as the business sees it. Never the secret or its hash. */
export type ApiKeyView = { id: string; prefix: string; mode: string; label: string; allowedCidrs: string[]; tps: number; status: string;
  createdAt: Date; lastUsedAt: Date | null };
const KEY_COLS = "id, prefix, mode, label, allowed_cidrs, tps, status, created_at, last_used_at";
const toKey = (r: Record<string, unknown>): ApiKeyView => ({ id: r.id as string, prefix: r.prefix as string, mode: r.mode as string, label: r.label as string,
  allowedCidrs: r.allowed_cidrs as string[], tps: r.tps as number, status: r.status as string, createdAt: r.created_at as Date, lastUsedAt: (r.last_used_at as Date) ?? null });

// Businesses can't make API keys any more (owner, 21 Dec 2026, migration 0106): there is one platform API and each
// person signs in to it with their SMS username and password (signins.ts). Old keys are listed and can be revoked.

/** Revokes a key at once. A revoked key can't be turned back on; make a new one instead. */
export function revokeApiKey(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asBusiness(actor, "sms.manage", async (q) => {
    const p = z.object({ keyId: uuid }).strict().safeParse(input);
    if (!p.success) return fail("That key wasn't found.");
    const row = (await q.query<{ prefix: string }>(
      "update messaging.api_keys set status = 'revoked', revoked_at = now() where id = $1 and status = 'active' returning prefix", [p.data.keyId])).rows[0];
    if (!row) return fail("That key wasn't found or is already revoked.");
    await audit(q, { action: "sms.api_key_revoked", targetType: "api_key", targetId: p.data.keyId, ...meta4(meta), metadata: { prefix: row.prefix } });
    return done("Key revoked. Requests using it are refused from now on.", undefined);
  });
}

/** The business's API keys, newest first. */
export function listApiKeys(actor: Actor): Promise<ApiKeyView[]> {
  return asBusiness(actor, "sms.manage", async (q) => (await q.query(`select ${KEY_COLS} from messaging.api_keys order by created_at desc limit 100`)).rows.map(toKey));
}

// ---------- Webhooks for delivery reports (business) ----------

/** The key webhook secrets are derived from (shared with the gateway as SMSGW_WEBHOOK_KEY). */
function webhookKey(): Buffer {
  const k = process.env.SMS_WEBHOOK_KEY;
  if (!k) throw new Error("SMS_WEBHOOK_KEY is not set");
  const key = Buffer.from(k, "base64");
  if (key.length !== 32) throw new Error("SMS_WEBHOOK_KEY must be 32 bytes, base64");
  return key;
}

/** The business's webhook as it sees it: the address only. The secret is shown once, when made or rotated. */
export type WebhookView = { url: string | null; secretVersion: number; updatedAt: Date | null };

/** The business's default webhook for delivery reports of messages sent through the HTTP API. */
export function getWebhook(actor: Actor): Promise<WebhookView> {
  return asBusiness(actor, "sms.manage", async (q) => {
    const r = (await q.query<{ url: string | null; secret_version: number; updated_at: Date }>(
      "select url, secret_version, updated_at from messaging.webhook_settings")).rows[0];
    return { url: r?.url ?? null, secretVersion: r?.secret_version ?? 1, updatedAt: r?.updated_at ?? null };
  });
}

/**
 * Sets (or, with null, removes) the default webhook. The signing secret is returned once whenever the business
 * first sets an address or moves to a different host: a new host gets a new secret (finding S-060), so whoever held
 * the old address can't sign reports for the new one. A changed path on the same host keeps the secret. Reports
 * still waiting go to the new address (database trigger guard_webhook_settings).
 */
export function setWebhook(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ secret: string | null }>> {
  return asBusiness(actor, "sms.manage", async (q, tenantId) => {
    const p = z.object({ url: z.string().trim().nullable() }).strict().safeParse(input);
    if (!p.success) return fail("Enter the address reports should go to.", "url");
    const url = p.data.url || null;
    // Clearing the address is always allowed; setting one needs the webhook feature on (0098).
    if (url) { const off = await featureRefusal(q, tenantId, "webhooks"); if (off) return fail(off, "url"); }
    if (url) { const problem = webhookUrlProblem(url); if (problem) return fail(problem, "url"); }
    const before = (await q.query<{ url: string | null; secret_version: number }>(
      "select url, secret_version from messaging.webhook_settings for update")).rows[0];
    const oldHost = before?.url ? new URL(before.url).host : null;
    const newHost = url ? new URL(url).host : null;
    // A secret is shown when an address appears for the first time or the host changes; a new host also rotates it.
    const rotate = !!before && !!url && oldHost !== null && oldHost !== newHost;
    const showSecret = !!url && (rotate || !before?.url);
    const row = (await q.query<{ secret_version: number }>(`insert into messaging.webhook_settings(tenant_id, url, updated_by, updated_at)
      values ($1, $2, $3, now()) on conflict (tenant_id) do update set url = excluded.url, updated_by = excluded.updated_by, updated_at = now(),
      secret_version = messaging.webhook_settings.secret_version + $4 returning secret_version`, [tenantId, url, actor.userId, rotate ? 1 : 0])).rows[0];
    // The host only: a path can carry the business's own tokens.
    await audit(q, { action: "sms.webhook_set", targetType: "tenant", targetId: tenantId, ...meta4(meta),
      metadata: { host: newHost, secretRotated: rotate } });
    const secret = showSecret ? webhookSecret(webhookKey(), tenantId, row.secret_version) : null;
    return done(!url ? "Webhook removed." : secret ? "Webhook saved. Copy the signing secret now: it won't be shown again." : "Webhook saved.", { secret });
  });
}

/** Makes a new signing secret at once (the old one stops working) and returns it once. */
export function rotateWebhookSecret(actor: Actor, meta: Meta): Promise<Result<{ secret: string }>> {
  return asBusiness(actor, "sms.manage", async (q, tenantId) => {
    // A row starts at version 1 (the database refuses anything else), then moves up one.
    await q.query("insert into messaging.webhook_settings(tenant_id, updated_by) values ($1, $2) on conflict (tenant_id) do nothing", [tenantId, actor.userId]);
    const r = (await q.query<{ secret_version: number }>(`update messaging.webhook_settings set secret_version = secret_version + 1,
      updated_by = $1, updated_at = now() returning secret_version`, [actor.userId])).rows[0];
    await audit(q, { action: "sms.webhook_secret_rotated", targetType: "tenant", targetId: tenantId, ...meta4(meta),
      metadata: { version: r.secret_version } });
    return done("New signing secret made. Copy it now: it won't be shown again. The old one stops working at once.",
      { secret: webhookSecret(webhookKey(), tenantId, r.secret_version) });
  });
}

// ---------- Campaigns (business; step 7, sms/design/queuing.md) ----------

/** A campaign as the business sees it. Never the encrypted text. */
export type CampaignView = { id: string; name: string; sender: string; class: string; parts: number; encoding: string; status: string;
  statusReason: string | null; perMinute: number; startAt: Date | null; recipients: number; accepted: number; refused: number;
  /** Left out at send time because they opted out after the upload (part of refused). */
  optedOut: number; createdAt: Date;
  /** Text hidden from everyone but the owner and its maker (0099). */
  sensitive: boolean;
  /** A repeating campaign's plan (the first send holds it): how often, how many sends, how many made, when the next is made. */
  repeatEvery: "day" | "week" | "month" | null; repeatTotal: number | null; repeatMade: number | null; repeatNextAt: Date | null;
  /** A later send of a repeating campaign: the first send's id and which send this is. */
  repeatOf: string | null; repeatNo: number | null };
const CAMPAIGN_COLS = "id, name, sender, class, parts, encoding, status, status_reason, per_minute, start_at, recipients, accepted, refused, opted_out, created_at, repeat_every, repeat_total, repeat_made, repeat_next_at, repeat_of, repeat_no, sensitive";
const toCampaign = (r: Record<string, unknown>): CampaignView => ({ id: r.id as string, name: r.name as string, sender: r.sender as string,
  class: r.class as string, parts: r.parts as number, encoding: r.encoding as string, status: r.status as string,
  statusReason: (r.status_reason as string) ?? null, perMinute: r.per_minute as number, startAt: (r.start_at as Date) ?? null,
  recipients: r.recipients as number, accepted: r.accepted as number, refused: r.refused as number, optedOut: r.opted_out as number, createdAt: r.created_at as Date,
  repeatEvery: (r.repeat_every as CampaignView["repeatEvery"]) ?? null, repeatTotal: (r.repeat_total as number) ?? null, repeatMade: (r.repeat_made as number) ?? null,
  repeatNextAt: (r.repeat_next_at as Date) ?? null, repeatOf: (r.repeat_of as string) ?? null, repeatNo: (r.repeat_no as number) ?? null, sensitive: r.sensitive === true });

/**
 * The database's per-business campaign limits (campaign_limits, findings S-070 and S-071) are raised as errors with a
 * hint; this turns them into a message the business can act on. The transaction has already rolled back, so nothing
 * was saved and no audit entry was written. Anything else is rethrown.
 */
async function withLimits<T>(work: Promise<Result<T>>): Promise<Result<T>> {
  try { return await work; } catch (e) {
    const hint = (e as { hint?: string }).hint;
    if (hint === "campaign_drafts") return fail("You have too many draft campaigns. Start or stop some, then try again.");
    if (hint === "campaign_waiting") return fail("Your campaigns have too many numbers waiting to be sent. Let some finish, then add more.", "numbers");
    if (hint === "campaign_running") return fail("You have as many campaigns running as your account allows. Let one finish or stop it first.");
    throw e;
  }
}

// ---------- Retrying failed messages (step 10, sms/design/lessons-from-current-platform.md) ----------

/**
 * Error codes where sending again can't help or may send twice: the number is wrong, barred or not in use; the text or
 * sender was refused (content rules, Do-Not-Disturb, or the network refusing the sender name); a restart left it
 * unclear whether it went (the business was told it won't be sent again); or part of a long text already went out
 * (gw_error_meaning explains each). Retrying these only spends credits (finding S-118).
 */
const NO_RETRY_CODES = new Set(["1", "10", "11", "72", "73", "1025", "1026", "1042", "held_refused", "restart",
  "dlr:1", "dlr:9", "dlr:11", "dlr:13"]);
/** At most this many retry drafts from one call, so one retry can't use up the business's draft limit. */
const RETRY_MAX_DRAFTS = 5;
/** An "unknown" message may still be confirmed late, so it is retried only once it is this old (finding S-118). */
const RETRY_UNKNOWN_AFTER_MS = 24 * 3_600_000;
/** Ends the retry transaction with a refusal, so nothing it made is kept. */
class RetryRefused extends Error { constructor(readonly result: { ok: false; error: string; field?: string }) { super(result.error); } }

/**
 * Prepares failed messages to be sent again (a lesson from today's platform, which had no bulk fix). The business
 * picks failed, expired or unknown messages by id; those with the same sender, class and text become one draft
 * campaign, so the usual flow follows: the per-network count and cost (campaignBreakdown), then Send
 * (startCampaign). Nothing is sent or charged here. Each retry is a new message, charged when accepted (no refunds,
 * owner's decision 11 Dec 2026).
 *
 * Safety (findings S-115 and S-118): the drafts are made, filled and sealed in one transaction, and a sealed retry
 * draft can't take other numbers or a new text, so nobody can add their own number to read a message they never saw.
 * Messages that came in through the API or SMPP need sms.manage (the permission that sees those doors). Each message
 * is retried at most once. Left out and counted: ids not found, not failed (or "unknown" for under a day), already
 * retried, needing sms.manage, codes where a retry can't help, texts gone (kept 90 days), and people now on the
 * opt-out list. The person retrying confirms these people agreed to get texts, as for any upload.
 */
export async function retryFailedMessages(actor: Actor, meta: Meta, input: unknown): Promise<Result<{
  drafts: { campaignId: string; numbers: number; optedOut: number }[];
  skipped: { notFound: number; notFailed: number; alreadyRetried: number; needsManage: number; wontHelp: number; textGone: number; tooManyGroups: number; sensitive: number };
}>> {
  const p = z.object({ ids: z.array(z.string().regex(/^[0-9a-f]{16}$/)).min(1, "Choose at least one message.").max(1000, "Choose up to 1,000 messages at a time."),
    consent: z.boolean().optional() }).strict().safeParse(input);
  if (!p.success) return fail(p.error.issues[0]?.message ?? "Choose the messages to retry.", "ids");
  if (p.data.consent !== true) return fail("Confirm that everyone on this list agreed to get texts from you.", "consent");
  const ids = [...new Set(p.data.ids)];
  const manage = can(actor, "sms.manage", { tenantId: actor.tenantId });
  try {
    return await withLimits(asBusiness(actor, "sms.send", async (q, tenantId) => {
      // One retry per business at a time, so two retries of the same messages can't both pass the "already retried"
      // check (the primary key on message_retries would refuse the second anyway, with a less helpful error).
      await q.query("select pg_advisory_xact_lock(hashtextextended('sms-retry:' || $1, 0))", [tenantId]);
      const rows = (await q.query<{ id: string; ref: string; status: string; class: string; sender: string; door: string; error_code: string | null;
        msisdn: string; text_enc: string | null; done_at: Date | null; accepted_at: Date; retried: boolean; hidden: boolean; sensitive: boolean }>(
        `select m.id::text, m.ref, m.status, m.class, m.sender, m.door, m.error_code, m.msisdn::text, t.text_enc, m.done_at, m.accepted_at,
                exists (select 1 from messaging.message_retries r where r.message_id = m.id) retried,
                ${SENSITIVE_HIDDEN} hidden, coalesce(c.sensitive, false) sensitive
           from messaging.messages m left join messaging.message_texts t on t.message_id = m.id
           left join messaging.campaigns c on c.id = m.campaign_id
          where m.ref = any($1::text[]) order by m.id`, [ids])).rows;
      const skipped = { notFound: ids.length - rows.length, notFailed: 0, alreadyRetried: 0, needsManage: 0, wontHelp: 0, textGone: 0, tooManyGroups: 0, sensitive: 0 };
      const groups = new Map<string, { sender: string; cls: "transactional" | "marketing"; text: string; sensitive: boolean; numbers: Set<string>; messages: string[]; refs: string[] }>();
      const now = Date.now();
      for (const r of rows) {
        const settled = r.status !== "unknown" || now - (r.done_at ?? r.accepted_at).getTime() >= RETRY_UNKNOWN_AFTER_MS;
        // OTP isn't retried: a code that late is no use, and campaigns don't carry OTP.
        if (!["failed", "expired", "unknown"].includes(r.status) || r.class === "otp" || !settled) { skipped.notFailed++; continue; }
        if (r.retried) { skipped.alreadyRetried++; continue; }
        if (r.door !== "web" && !manage) { skipped.needsManage++; continue; }
        // A sensitive campaign's text is only for the owner and its maker (0099); a retry would show it to whoever retries.
        if (r.hidden) { skipped.sensitive++; continue; }
        if (r.error_code && NO_RETRY_CODES.has(r.error_code)) { skipped.wontHelp++; continue; }
        let text: string | null = null;
        try { text = r.text_enc ? decryptSmsText(tenantId, r.ref, r.text_enc) : null; } catch { text = null; }
        if (text === null) { skipped.textGone++; continue; }
        // Sensitive messages (0099) go into their own sensitive draft, so a retry never strips the protection (S-283).
        const k = JSON.stringify([r.sender, r.class, text, r.sensitive]);
        const g = groups.get(k) ?? { sender: r.sender, cls: r.class as "transactional" | "marketing", text, sensitive: r.sensitive, numbers: new Set<string>(), messages: [], refs: [] };
        g.numbers.add(r.msisdn); g.messages.push(r.id); g.refs.push(r.ref);
        groups.set(k, g);
      }
      const all = [...groups.values()];
      for (const g of all.slice(RETRY_MAX_DRAFTS)) skipped.tooManyGroups += g.numbers.size;
      const chosen = all.slice(0, RETRY_MAX_DRAFTS);
      if (!chosen.length) throw new RetryRefused(fail("None of those messages can be retried. Check that they failed, weren't retried already and were sent in the last 90 days.", "ids"));
      const day = new Date().toISOString().slice(0, 10);
      const drafts: { campaignId: string; numbers: number; optedOut: number }[] = [];
      for (const g of chosen) {
        // The usual steps in this transaction, so the sender check, draft limits, opt-outs and audit entries all apply.
        const made = await newCampaign(q, tenantId, actor, meta, { name: `Retry of failed messages ${day}`, sender: g.sender, class: g.cls, text: g.text, sensitive: g.sensitive }, true);
        if (!made.ok) throw new RetryRefused(made);
        const id = made.data.campaign.id;
        const added = await putNumbers(q, tenantId, meta, id, [...g.numbers]);
        if (!added.ok) throw new RetryRefused(added);
        await q.query("update messaging.campaigns set sealed = true where id = $1", [id]);
        await q.query(`insert into messaging.message_retries(message_id, tenant_id, campaign_id, retried_by)
          select unnest($1::bigint[]), $2, $3, $4`, [g.messages, tenantId, id, actor.userId]);
        drafts.push({ campaignId: id, numbers: added.data.added, optedOut: added.data.optedOut });
        // The messages each draft retries, by their public ids, so the evidence says what was sent again.
        await audit(q, { action: "sms.retry_prepared", targetType: "sms_campaign", targetId: id, ...meta4(meta),
          metadata: { messages: g.refs, numbers: added.data.added, optedOut: added.data.optedOut, ...skipped } });
      }
      return done("Retry drafts are ready. Check the count and cost for each, then send them.", { drafts, skipped });
    }));
  } catch (e) {
    if (e instanceof RetryRefused) return e.result;
    throw e;
  }
}

/** Most numbers in one campaign, and in one upload call (bigger lists are sent in pieces). */
export const CAMPAIGN_MAX_NUMBERS = 1_000_000;
/** Most numbers in one upload call; bigger lists are sent in pieces so one request stays small. */
export const CAMPAIGN_UPLOAD_CHUNK = 50_000;

/** What the business is told when my_sender_problem (0124) refuses a sender name. */
export const SENDER_PROBLEMS: Record<string, string> = {
  format: "Use up to 11 letters, digits, spaces, dots, dashes or &, with at least one letter, or one of your own numbers.",
  generic: "That name could belong to anyone, or uses an authority's or a network's name, so networks refuse it. Use your business or brand name.",
  protected: "That name belongs to another business, or looks like it. Use your own business or brand name.",
  number: "You can only send from your own number: one we set up for replies, or one registered under Sender IDs. Use your business or brand name instead.",
};

const NewCampaign = z.object({
  name: z.string().trim().min(1, "Give the campaign a name.").max(80),
  sender: z.string().trim().min(1, "Type the sender name people will see.").max(15, "Keep the sender name to 11 letters or 15 digits."),
  class: z.enum(["transactional", "marketing"]),
  text: z.string().min(1, "Write the message.").max(1530, "Keep the message to 10 parts (about 1,530 characters)."),
  /**
   * Sensitive (BetaSMS spec phase 4a, 0099): the text is hidden from everyone in the business except the owner and the
   * person who made it (downloads leave it blank; a retry needs one of them). Platform staff never see texts anyway.
   */
  sensitive: z.boolean().optional(),
}).strict();

/** Makes a draft campaign: a text from one of the business's approved sender names. Numbers are added next. */
export function createCampaign(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ campaign: CampaignView }>> {
  return withLimits(asBusiness(actor, "sms.send", async (q, tenantId) => {
    const p = NewCampaign.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the details and try again.", p.error.issues[0]?.path.join("."));
    const off = await featureRefusal(q, tenantId, "web");
    if (off) return fail(off);
    return newCampaign(q, tenantId, actor, meta, p.data, false);
  }));
}

/**
 * Saves a draft in the caller's transaction (createCampaign, and retryFailedMessages, which must make, fill and seal
 * its drafts in one transaction, finding S-115). [retry] marks a retry draft: its message can never be changed.
 */
async function newCampaign(q: Queryable, tenantId: string, actor: Actor, meta: Meta, data: z.infer<typeof NewCampaign>, retry: boolean): Promise<Result<{ campaign: CampaignView }>> {
  const p = { data };
  {
    // Any sender name, no request or approval (owner, 22 Dec 2026, migration 0124). Still refused: a badly formed name,
    // a generic or authority's name, another business's protected name or reply number. The gateway checks again.
    const problem = (await q.query<{ p: string | null }>("select messaging.my_sender_problem($1) p", [p.data.sender])).rows[0].p;
    if (problem) return fail(SENDER_PROBLEMS[problem] ?? SENDER_PROBLEMS.format, "sender");
    // Transactional only for a business the super admin turned it on for (owner, 13 Dec 2026), and still only from a
    // name approved for it with documents (owner kept this on 22 Dec 2026, S-417): one-time codes and alerts are what
    // scammers fake. The gateway's database check refuses each message again otherwise.
    if (p.data.class === "transactional" && !(await q.query("select messaging.my_transactional() ok")).rows[0].ok)
      return fail("Transactional messages aren't turned on for your business yet. Ask us to turn them on, or choose marketing.", "class");
    if (p.data.class === "transactional" && !(await q.query<{ ok: boolean }>(
      "select exists (select 1 from messaging.sender_ids where lower(sender) = lower($1) and status = 'approved' and transactional) ok", [p.data.sender])).rows[0].ok)
      return fail("Alerts and codes go only from a sender name we've checked for them. Send its documents under Sender IDs, or choose marketing.", "sender");
    const { parts, encoding } = smsParts(p.data.text);
    if (parts > 10) return fail("Keep the message to 10 parts.", "text");
    const id = (await q.query<{ id: string }>("select gen_random_uuid() id")).rows[0].id;
    const row = (await q.query(`insert into messaging.campaigns(id, tenant_id, name, sender, class, text_enc, parts, encoding, created_by, retry, sensitive)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning ${CAMPAIGN_COLS}`,
      [id, tenantId, p.data.name, p.data.sender, p.data.class, encryptSmsText(tenantId, `campaign:${id}`, p.data.text), parts, encoding, actor.userId, retry, p.data.sensitive === true])).rows[0];
    await audit(q, { action: "sms.campaign_created", targetType: "sms_campaign", targetId: id, ...meta4(meta),
      metadata: { class: p.data.class, parts, retry, sensitive: p.data.sensitive === true } });
    return done("Campaign saved as a draft. Add the numbers next.", { campaign: toCampaign(row) });
  }
}

/**
 * Adds numbers to a draft campaign, up to [CAMPAIGN_UPLOAD_CHUNK] per call and [CAMPAIGN_MAX_NUMBERS] in all. Numbers
 * are cleaned up (local 080… forms become 234…), and invalid ones and repeats are counted, not added. People on the
 * shared opt-out list are left out (finding S-066, marketing rule 6), and the person uploading confirms the people on
 * the list agreed to get texts; that confirmation is kept in the audit log with the upload.
 */
export function addCampaignNumbers(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ added: number; invalid: number; repeated: number; optedOut: number; total: number }>> {
  return withLimits(asBusiness(actor, "sms.send", async (q, tenantId) => {
    const p = z.object({ campaignId: uuid, numbers: z.array(z.string().max(30)).min(1).max(CAMPAIGN_UPLOAD_CHUNK), consent: z.boolean().optional() }).strict().safeParse(input);
    if (!p.success) return fail(`Send 1 to ${CAMPAIGN_UPLOAD_CHUNK.toLocaleString("en")} numbers at a time.`, "numbers");
    if (p.data.consent !== true) return fail("Confirm that everyone on this list agreed to get texts from you.", "consent");
    const hidden = await sensitiveRefusal(q, p.data.campaignId);
    if (hidden) return fail(hidden);
    return putNumbers(q, tenantId, meta, p.data.campaignId, p.data.numbers);
  }));
}

/** Adds numbers in the caller's transaction (addCampaignNumbers, and retryFailedMessages before it seals the draft). */
async function putNumbers(q: Queryable, tenantId: string, meta: Meta, campaignId: string, numbers: string[]): Promise<Result<{ added: number; invalid: number; repeated: number; optedOut: number; total: number }>> {
  const p = { data: { campaignId, numbers } };
  {
    const c = (await q.query<{ status: string; sealed: boolean }>("select status, sealed from messaging.campaigns where id = $1 for update", [p.data.campaignId])).rows[0];
    if (!c) return fail("That campaign wasn't found.");
    if (c.status !== "draft") return fail("Numbers can be added only before the campaign starts.");
    if (c.sealed) return fail("This retry draft already has its numbers. Make a new campaign to send to other people.");
    const clean = new Set<string>();
    let invalid = 0;
    for (const raw of p.data.numbers) { const n = normaliseMsisdn(raw); if (n) clean.add(n); else invalid++; }
    // The shared opt-out list, checked by fingerprint in batches of 500 (the privacy module's own check). Numbers go
    // with their + country code (normaliseMsisdn gives full international digits), so an opt-out from another
    // country with the same last 10 digits isn't taken for this one once the privacy module compares country codes.
    const list = [...clean];
    const out = await optedOutPeople(q, list.map((phone) => ({ phone: `+${phone}` })));
    for (const i of out) clean.delete(list[i]);
    const optedOut = out.size;
    const before = (await q.query<{ n: number; next: number }>(
      "select count(*)::int n, coalesce(max(seq), 0)::int next from messaging.campaign_recipients where campaign_id = $1", [p.data.campaignId])).rows[0];
    if (before.n + clean.size > CAMPAIGN_MAX_NUMBERS) return fail(`A campaign can have at most ${CAMPAIGN_MAX_NUMBERS.toLocaleString("en")} numbers.`, "numbers");
    // One statement for the whole piece (no query per number), keeping upload order.
    const added = (await q.query(`insert into messaging.campaign_recipients(campaign_id, seq, tenant_id, msisdn)
      select $1, $2 + o, $3, m::bigint from unnest($4::text[]) with ordinality u(m, o)
      on conflict (campaign_id, msisdn) do nothing`, [p.data.campaignId, before.next, tenantId, [...clean]])).rowCount ?? 0;
    const total = before.n + added;
    await q.query("update messaging.campaigns set recipients = $2 where id = $1", [p.data.campaignId, total]);
    await audit(q, { action: "sms.campaign_numbers_added", targetType: "sms_campaign", targetId: p.data.campaignId, ...meta4(meta),
      metadata: { added, invalid, optedOut, total, consentConfirmed: true } });
    return done(`${added.toLocaleString("en")} numbers added.`, { added, invalid, repeated: p.data.numbers.length - invalid - optedOut - added, optedOut, total });
  }
}

/** One line of the breakdown shown before Send: numbers and cost on one network. */
export type BreakdownLine = { country: string; network: string; numbers: number; priceUcr: number | null; costUcr: number | null };

/**
 * What a campaign will cost, per network (MTN, Airtel, Glo, 9mobile, other) with counts, before it is sent (owner's
 * decision, 11 Dec 2026), and the balance it will be charged from. Numbers on the DND list are skipped when sent and
 * never charged, so the real cost can be lower.
 */
export function campaignBreakdown(actor: Actor, input: unknown): Promise<Result<{ lines: BreakdownLine[]; totalUcr: number; unpriced: number; balanceUcr: number }>> {
  return asBusiness(actor, "sms.send", async (q) => {
    const p = z.object({ campaignId: uuid }).strict().safeParse(input);
    if (!p.success) return fail("That campaign wasn't found.");
    const e = await estimate(q, p.data.campaignId);
    if (!e) return fail("That campaign wasn't found.");
    const bal = (await q.query<{ b: string | null }>("select messaging.my_sms_balance()::text b")).rows[0];
    return done("Breakdown ready.", { ...e, balanceUcr: Number(bal.b ?? 0) });
  });
}

/**
 * The per-network count and cost of a campaign's waiting numbers, in the caller's transaction (the breakdown before
 * Send, and Send's allowance check). Null when the campaign isn't one the caller can see.
 */
async function estimate(q: Queryable, campaignId: string): Promise<{ lines: BreakdownLine[]; totalUcr: number; unpriced: number } | null> {
  const c = (await q.query<{ class: string; parts: number }>("select class, parts from messaging.campaigns where id = $1", [campaignId])).rows[0];
  if (!c) return null;
  // Counted per prefix in SQL (a million numbers never leave the database), then named per network here.
  const prefixes = (await q.query<{ prefix: string; n: number }>(`select case when msisdn between 2340000000000 and 2349999999999
      then substr(msisdn::text, 4, 4) else 'x' end prefix, count(*)::int n
    from messaging.campaign_recipients where campaign_id = $1 and state = 0 group by 1`, [campaignId])).rows;
  const counts = new Map<string, number>();
  for (const r of prefixes) {
    const place = r.prefix === "x" ? { country: "XX", network: "other" } : numberPlace("234" + r.prefix + "000000");
    const k = `${place.country}:${place.network}`;
    counts.set(k, (counts.get(k) ?? 0) + r.n);
  }
  const lines: BreakdownLine[] = [];
  let total = 0, unpriced = 0;
  for (const [k, n] of [...counts.entries()].sort()) {
    const [country, network] = k.split(":");
    const price = country === "XX" ? null : (await q.query<{ p: string | null }>("select messaging.my_price($1,$2,$3)::text p", [country, network, c.class])).rows[0].p;
    const per = price === null ? null : Number(price);
    const cost = per === null ? null : per * c.parts * n;
    if (cost === null) unpriced += n; else total += cost;
    lines.push({ country, network, numbers: n, priceUcr: per, costUcr: cost });
  }
  return { lines, totalUcr: total, unpriced };
}

const StartCampaign = z.object({
  campaignId: uuid,
  perMinute: z.number().int().min(1).max(60_000).default(600),
  startAt: z.coerce.date().optional(),
  /** Send it again every day, week or month, this many times in all (BetaSMS spec: "multiple scheduling"). */
  repeat: z.object({ every: z.enum(["day", "week", "month"]), times: z.number().int().min(2).max(52) }).strict().optional(),
}).strict();

/**
 * Starts a draft campaign at the chosen speed, now or at a set time. The gateway releases it and charges each message
 * as it is accepted. With `repeat`, this send is the first of a series: each later send is made a day before it is due
 * ([releaseRepeats]), with the same text and numbers, in the sender's own session, so their allowance is checked again
 * then and each send can be paused or stopped on its own.
 */
export function startCampaign(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  let bigUcr = 0;
  return withLimits(asBusiness(actor, "sms.send", async (q, tenantId) => {
    const p = StartCampaign.safeParse(input);
    if (!p.success) return fail("Choose a speed of 1 to 60,000 messages a minute.", "perMinute");
    // Feature switches (0098): sending from the site, a later start (more than 5 minutes ahead) and repeats.
    const off = await featureRefusal(q, tenantId, "web")
      ?? (p.data.startAt && p.data.startAt.getTime() > Date.now() + 5 * 60_000 ? await featureRefusal(q, tenantId, "scheduling") : null)
      ?? (p.data.repeat ? await featureRefusal(q, tenantId, "repeats") : null);
    if (off) return fail(off, p.data.repeat ? "repeat" : "startAt");
    if (p.data.startAt && p.data.startAt.getTime() > Date.now() + 30 * 86_400_000) return fail("Choose a start within the next 30 days.", "startAt");
    const hidden = await sensitiveRefusal(q, p.data.campaignId);
    if (hidden) return fail(hidden);
    if (p.data.repeat) {
      // Checked before anything changes, so a refusal leaves the draft as it was.
      const kind = (await q.query<{ repeat_of: string | null; retry: boolean }>("select repeat_of, retry from messaging.campaigns where id = $1", [p.data.campaignId])).rows[0];
      if (kind?.repeat_of || kind?.retry) return fail("This campaign can't repeat. Make a new campaign to send on a schedule.", "repeat");
      // A series runs at most about three months from its first send (finding S-242): the people on the list agreed
      // once, at upload, and a schedule for years would go far past what they agreed to.
      const from = p.data.startAt ?? new Date();
      if (nextRepeat(from, p.data.repeat.every, p.data.repeat.times - 1).getTime() > from.getTime() + REPEAT_MAX_DAYS * 86_400_000)
        return fail(`A repeating campaign can run for up to ${REPEAT_MAX_DAYS} days from its first send. Choose fewer sends.`, "repeat");
    }
    const r = await q.query("update messaging.campaigns set per_minute = $2 where id = $1 and status = 'draft'", [p.data.campaignId, p.data.perMinute]);
    if (!r.rowCount) return fail("Only a draft campaign can be started.");
    // Staff send within the allowance the owner gave them (owner, 20 Dec 2026). The expected cost is kept on the
    // campaign so what is still to go out stays held against the allowance; the row lock stops two starts at once.
    const e = await estimate(q, p.data.campaignId);
    const refusal = await allowanceRefusal(q, actor.tenantId!, actor, e?.totalUcr ?? 0, e?.unpriced ?? 0);
    if (refusal) return fail(refusal);
    await q.query("update messaging.campaigns set allowance_ucr = $2 where id = $1", [p.data.campaignId, e?.totalUcr ?? 0]);
    const ok1 = (await q.query<{ ok: boolean }>("select messaging.set_campaign_state($1, 'start', $2) ok", [p.data.campaignId, p.data.startAt ?? null])).rows[0].ok;
    if (!ok1) return fail("Add at least one number before starting.");
    const rp = p.data.repeat;
    if (rp) {
      const first = (await q.query<{ start_at: Date }>("select start_at from messaging.campaigns where id = $1", [p.data.campaignId])).rows[0];
      // A later send or a sealed retry can't start a series of its own (one plan per series; retries go once).
      await q.query("update messaging.campaigns set repeat_every = $2, repeat_total = $3, repeat_made = 1, repeat_next_at = $4 where id = $1",
        [p.data.campaignId, rp.every, rp.times, nextRepeat(first.start_at, rp.every, 1)]);
    }
    // Spending alerts (0099): the owner hears when someone else starts a campaign over their level.
    const named = (await q.query<{ name: string }>("select name from messaging.campaigns where id = $1", [p.data.campaignId])).rows[0];
    await noteBigCampaign(q, actor, { id: p.data.campaignId, name: named?.name ?? "", totalUcr: e?.totalUcr ?? 0 });
    bigUcr = e?.totalUcr ?? 0;
    await audit(q, { action: "sms.campaign_started", targetType: "sms_campaign", targetId: p.data.campaignId, ...meta4(meta),
      metadata: { perMinute: p.data.perMinute, startAt: p.data.startAt?.toISOString() ?? null, estimateUcr: e?.totalUcr ?? 0, unpriced: e?.unpriced ?? 0,
        repeat: rp ?? null } });
    return done(rp ? `Campaign started. It will be sent ${rp.times} times in all, every ${rp.every}.` : "Campaign started. Messages go out at the speed you chose.", undefined);
  })).then(async (r) => {
    if (r.ok && actor.tenantId) {
      const id = (input as { campaignId: string }).campaignId;
      await screenNow(actor.tenantId, id);
      // Our own alert for a campaign over the platform's level, once the start is committed (its own transaction).
      // A failure is logged without personal data (finding S-288) rather than failing a Send that already committed.
      await alertBigCampaign(actor.tenantId, id, bigUcr).catch((e: unknown) => console.error(JSON.stringify({ level: "error", msg: "big campaign alert failed", error: String((e as Error)?.message ?? e).slice(0, 200) })));
    }
    return r;
  });
}

/** Pauses, resumes or stops a campaign. Stopping cancels its messages not yet sent; charges stand (refunds are manual). */
export function setCampaignState(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return withLimits(asBusiness(actor, "sms.send", async (q, tenantId) => {
    const p = z.object({ campaignId: uuid, action: z.enum(["pause", "resume", "stop"]) }).strict().safeParse(input);
    if (!p.success) return fail("That campaign wasn't found.");
    if (p.data.action === "resume") {
      // Sending from the site switched off (0098, finding S-275): pausing and stopping stay allowed, resuming doesn't.
      const off = (await featureRefusal(q, tenantId, "web")) ?? (await sensitiveRefusal(q, p.data.campaignId));
      if (off) return fail(off);
      const refusal = await resumeRefusal(q, actor.tenantId!, actor, p.data.campaignId);
      if (refusal) return fail(refusal);
    }
    const ok1 = (await q.query<{ ok: boolean }>("select messaging.set_campaign_state($1, $2) ok", [p.data.campaignId, p.data.action])).rows[0].ok;
    if (!ok1) return fail(`The campaign can't be ${p.data.action === "stop" ? "stopped" : p.data.action + "d"} now. Refresh to see its state.`);
    await audit(q, { action: `sms.campaign_${p.data.action === "stop" ? "stopped" : p.data.action + "d"}`, targetType: "sms_campaign",
      targetId: p.data.campaignId, ...meta4(meta) });
    return done(p.data.action === "pause" ? "Campaign paused." : p.data.action === "resume" ? "Campaign resumed." :
      "Campaign stopped. Messages not yet sent are cancelled.", undefined);
  })).then(async (r) => {
    const i = input as { campaignId: string; action: string };
    if (r.ok && i.action === "resume" && actor.tenantId) await screenNow(actor.tenantId, i.campaignId);
    return r;
  });
}

// ---------- Address book to campaign, and repeating campaigns (BetaSMS spec, Phase 1, migration 0095) ----------

/**
 * Adds the numbers of one or more address book groups to a draft campaign, in pieces of [CAMPAIGN_UPLOAD_CHUNK]
 * through the same path as an upload (clean-up, repeats dropped, the shared opt-out list checked, the size cap), all in
 * one transaction. Only groups the person can see are read (the department rule applies to groups too). The person
 * confirms consent again, since a campaign may be for a different purpose than the list was collected for.
 */
export function addGroupsToCampaign(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ added: number; optedOut: number; repeated: number; total: number }>> {
  return withLimits(asBusiness(actor, "sms.send", async (q, tenantId) => {
    const p = z.object({ campaignId: uuid, groupIds: z.array(uuid).min(1).max(20), consent: z.boolean().optional() }).strict().safeParse(input);
    if (!p.success) return fail("Choose 1 to 20 groups.", "groupIds");
    const off = await featureRefusal(q, tenantId, "address_book");
    if (off) return fail(off, "groupIds");
    if (p.data.consent !== true) return fail("Confirm that everyone in these groups agreed to get texts from you.", "consent");
    const hidden = await sensitiveRefusal(q, p.data.campaignId);
    if (hidden) return fail(hidden);
    const ids = [...new Set(p.data.groupIds)];
    const seen = (await q.query<{ id: string }>("select id::text from messaging.contact_groups where id = any($1::uuid[]) and deleted_at is null", [ids])).rows;
    if (seen.length !== ids.length) return fail("One of those groups wasn't found. It may have been deleted, or it belongs to another department.", "groupIds");
    // Refused up front when the groups can't fit (finding S-244), so a big request never holds locks only to fail.
    const room = (await q.query<{ size: number; now: number }>(`select (select coalesce(sum(size), 0) from messaging.contact_groups where id = any($1::uuid[]))::int size,
      (select recipients from messaging.campaigns where id = $2)::int now`, [ids, p.data.campaignId])).rows[0];
    if (room.size + (room.now ?? 0) > CAMPAIGN_MAX_NUMBERS) return fail(`These groups hold ${room.size.toLocaleString("en")} numbers; a campaign can have at most ${CAMPAIGN_MAX_NUMBERS.toLocaleString("en")}. Choose fewer groups.`, "groupIds");
    let added = 0, optedOut = 0, repeated = 0, total = 0, after = "0";
    // Keyset pages by number, so a million-number group is read in steps without offsets.
    for (;;) {
      const rows = (await q.query<{ m: string }>(`select distinct msisdn::text m from messaging.contacts where group_id = any($1::uuid[]) and msisdn > $2::bigint
        order by 1 limit ${CAMPAIGN_UPLOAD_CHUNK}`, [ids, after])).rows;
      if (!rows.length) break;
      const r = await putNumbers(q, tenantId, meta, p.data.campaignId, rows.map((x) => x.m));
      if (!r.ok) return r;
      added += r.data.added; optedOut += r.data.optedOut; repeated += r.data.repeated; total = r.data.total;
      after = rows[rows.length - 1].m;
      if (rows.length < CAMPAIGN_UPLOAD_CHUNK) break;
    }
    await audit(q, { action: "sms.campaign_groups_added", targetType: "sms_campaign", targetId: p.data.campaignId, ...meta4(meta),
      metadata: { groups: ids, added, optedOut, consentConfirmed: true } });
    return done(`${added.toLocaleString("en")} numbers added from ${ids.length === 1 ? "the group" : `${ids.length} groups`}.`, { added, optedOut, repeated, total });
  }));
}

/** When the next send of a series is due: `made` sends after the first, a day, week or calendar month apart. */
function nextRepeat(first: Date, every: "day" | "week" | "month", made: number): Date {
  const d = new Date(first);
  if (every === "day") d.setUTCDate(d.getUTCDate() + made);
  else if (every === "week") d.setUTCDate(d.getUTCDate() + 7 * made);
  else d.setUTCMonth(d.getUTCMonth() + made);
  return d;
}

/** How long a series may run from its first send (finding S-242): about three months. */
const REPEAT_MAX_DAYS = 92;

/** How far ahead a repeat is made: a day, so it shows under Campaigns and passes the opt-out check like any other. */
const REPEAT_AHEAD = "1 day";

/**
 * Scheduled job: makes the next send of each repeating campaign that is due within a day. Each copy is made in the
 * session of the person who pressed Send (so the department rule, their allowance and the running-campaign limit are
 * checked again now, not only at the first Send), with the same text (sealed again for the copy's own id) and the same
 * numbers; the shared opt-out list is checked again before its numbers go. If the sender has left, lost their
 * allowance or the business can't send, the series ends and the reason is recorded. One series failing never holds
 * back the others.
 */
export async function releaseRepeats(): Promise<{ made: number; ended: number }> {
  const due = await withPlatform({ userId: SYSTEM_USER_ID }, async (q) =>
    (await q.query<{ id: string; tenant_id: string; started_by: string | null }>("select id::text, tenant_id::text, started_by::text from messaging.repeats_due($1::interval)", [REPEAT_AHEAD])).rows);
  let made = 0, ended = 0;
  for (const d of due) {
    try {
      const r = await makeRepeat(d.tenant_id, d.id, d.started_by);
      if (r === "made") made++; else ended++;
    } catch (e) {
      ended++;
      // The series is ended so it isn't tried every tick; the owner sees why on the campaign.
      await withSystem(d.tenant_id, async (q) => {
        await q.query("update messaging.campaigns set repeat_next_at = null where id = $1", [d.id]);
        await audit(q, { action: "sms.campaign_repeat_ended", targetType: "sms_campaign", targetId: d.id, metadata: { by: "scheduled_job", reason: "error", error: String((e as Error).message).slice(0, 200) } });
      });
    }
  }
  return { made, ended };
}

/** Ends a repeat attempt and rolls back its transaction; the reason is recorded when the series is ended. */
class RepeatEnd extends Error { constructor(readonly reason: string) { super(reason); } }

/** Makes one series' next send, or ends the series with its reason. */
async function makeRepeat(tenantId: string, rootId: string, startedBy: string | null): Promise<"made" | "ended"> {
  const end = (reason: string) => withSystem(tenantId, async (q) => {
    await q.query("update messaging.campaigns set repeat_next_at = null where id = $1", [rootId]);
    await audit(q, { action: "sms.campaign_repeat_ended", targetType: "sms_campaign", targetId: rootId, metadata: { by: "scheduled_job", reason } });
    return "ended" as const;
  });
  if (!startedBy) return end("no_sender");
  const who = await withSystem(tenantId, async (q) => ({ user: await getUser(q, startedBy), tenant: await getTenant(q, tenantId), off: await partsOffFor(q, tenantId) }));
  if (!who.user || who.user.status !== "active" || !who.tenant || who.tenant.status !== "active") return end("sender_or_business_inactive");
  const actor: Actor = { userId: who.user.id, tenantId, role: actingRole(who.user.jobs, "sms.send", "/sms"), products: who.tenant.products, services: who.user.services ?? undefined };
  if (!can(actor, "sms.send", { tenantId }) || !partOn([...who.off, ...who.user.partsOff], "messaging")) return end("sender_cannot_send");
  // The super admin switched repeat sends off for this business (0098): the series ends rather than waiting.
  if (await withSystem(tenantId, (q) => featureRefusal(q, tenantId, "repeats"))) return end("repeats_switched_off");
  const out = await withTenant({ tenantId, userId: actor.userId, role: actor.role as "owner" }, async (q): Promise<"made" | string> => {
    const c = (await q.query<{ name: string; sender: string; class: string; text_enc: string; per_minute: number; start_at: Date; status: string;
      repeat_every: "day" | "week" | "month"; repeat_total: number; repeat_made: number; repeat_next_at: Date | null; sensitive: boolean }>(
      `select name, sender, class, text_enc, per_minute, start_at, status, repeat_every, repeat_total, repeat_made, repeat_next_at, sensitive
         from messaging.campaigns where id = $1 for update`, [rootId])).rows[0];
    if (!c) return "not_visible";
    if (!c.repeat_next_at) return "made";   // another tick got here first
    // Any pause or stop on the series ends it (finding S-241): a copy must never get round a pause, least of all one
    // the platform made (by_platform, review, blocked), which the business itself can't lift.
    if (c.status === "stopped" || c.status === "paused") return `first_send_${c.status}`;
    const held = (await q.query<{ h: boolean }>(`select coalesce(bool_or(status in ('paused','stopped') and status_reason in ('by_platform','review','blocked')), false) h
      from messaging.campaigns where repeat_of = $1`, [rootId])).rows[0].h;
    if (held) return "platform_hold";
    const no = c.repeat_made + 1;
    const text = decryptSmsText(tenantId, `campaign:${rootId}`, c.text_enc);
    const id = (await q.query<{ id: string }>("select gen_random_uuid()::text id")).rows[0].id;
    const { parts, encoding } = smsParts(text);
    // A later send of a sensitive campaign stays sensitive (0099).
    await q.query(`insert into messaging.campaigns(id, tenant_id, name, sender, class, text_enc, parts, encoding, per_minute, created_by, retry, repeat_of, repeat_no, sensitive)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,false,$11,$12,$13)`,
      [id, tenantId, `${c.name.replace(/ \(\d+ of \d+\)$/, "").slice(0, 66)} (${no} of ${c.repeat_total})`, c.sender, c.class,
        encryptSmsText(tenantId, `campaign:${id}`, text), parts, encoding, c.per_minute, actor.userId, rootId, no, c.sensitive === true]);
    const n = (await q.query(`insert into messaging.campaign_recipients(campaign_id, seq, tenant_id, msisdn)
      select $1, seq, tenant_id, msisdn from messaging.campaign_recipients where campaign_id = $2`, [id, rootId])).rowCount ?? 0;
    await q.query("update messaging.campaigns set recipients = $2 where id = $1", [id, n]);
    const e = await estimate(q, id);
    const refusal = await allowanceRefusal(q, tenantId, actor, e?.totalUcr ?? 0, e?.unpriced ?? 0);
    // Thrown, not returned, so the copy made above is rolled back with the transaction.
    if (refusal) throw new RepeatEnd("allowance");
    await q.query("update messaging.campaigns set allowance_ucr = $2 where id = $1", [id, e?.totalUcr ?? 0]);
    const started = (await q.query<{ ok: boolean }>("select messaging.set_campaign_state($1, 'start', $2) ok", [id, c.repeat_next_at])).rows[0].ok;
    if (!started) throw new RepeatEnd("could_not_start");
    const last = no >= c.repeat_total;
    await q.query("update messaging.campaigns set repeat_made = $2, repeat_next_at = $3 where id = $1",
      [rootId, no, last ? null : nextRepeat(c.start_at, c.repeat_every, no)]);
    await audit(q, { action: "sms.campaign_repeat_made", targetType: "sms_campaign", targetId: id,
      metadata: { by: "scheduled_job", series: rootId, no, of: c.repeat_total, startAt: c.repeat_next_at.toISOString(), estimateUcr: e?.totalUcr ?? 0 } });
    return "made";
  }).catch((err: unknown) => {
    if (err instanceof RepeatEnd) return err.reason;
    if ((err as { hint?: string })?.hint === "campaign_running") return "running_limit";
    throw err;
  });
  return out === "made" ? "made" : end(out);
}

/** Ends a repeating campaign's series: no more sends are made. Sends already made stay, to be stopped on their own. */
export function stopRepeats(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asBusiness(actor, "sms.send", async (q) => {
    const p = z.object({ campaignId: uuid }).strict().safeParse(input);
    if (!p.success) return fail("That campaign wasn't found.");
    const r = await q.query("update messaging.campaigns set repeat_next_at = null where id = $1 and repeat_next_at is not null", [p.data.campaignId]);
    if (!r.rowCount) return fail("That campaign isn't repeating any more.");
    await audit(q, { action: "sms.campaign_repeat_stopped", targetType: "sms_campaign", targetId: p.data.campaignId, ...meta4(meta) });
    return done("No more repeats will be made. Sends already scheduled can be stopped from Campaigns.", undefined);
  });
}

// ---------- Opt-out check at send time (finding S-180, owner's decision 14 Dec 2026) ----------

/** Most numbers checked for one campaign in one go: 50,000 fingerprints take well under a second. */
const SCREEN_CHUNK = 50_000;
/** Most numbers checked in one job tick across all campaigns, so the tick's other work isn't held up (S-193). */
const SCREEN_TICK = 200_000;
/** Ten minutes of sending at the campaign's real speed: two job ticks, inside the 15 minutes a check is good for. */
const windowFor = (speed: number) => Math.min(SCREEN_CHUNK, Math.max(100, speed * 10));

/**
 * Checks a campaign's next numbers, from the first one still waiting, against the shared opt-out list and releases
 * them to the gateway (which takes only numbers checked in the last 15 minutes, messaging.gw_campaign_take). Runs in
 * the business's system context, the only one that may record a check, so no business can release its numbers
 * unchecked. Returns how many numbers were checked and how many left out.
 */
async function screenCampaign(tenantId: string, campaignId: string, count: number): Promise<{ checked: number; out: number }> {
  return withSystem(tenantId, async (q) => {
    const from = (await q.query<{ f: number | null }>("select min(seq) - 1 f from messaging.campaign_recipients where campaign_id = $1 and state = 0", [campaignId])).rows[0].f;
    if (from === null) return { checked: 0, out: 0 };
    const rows = (await q.query<{ seq: number; msisdn: string }>(`select seq, msisdn::text from messaging.campaign_recipients
      where campaign_id = $1 and seq > $2 and state = 0 order by seq limit $3`, [campaignId, from, count])).rows;
    if (!rows.length) return { checked: 0, out: 0 };
    // With their + country code, like the upload check, so a STOP from another country with the same last 10 digits
    // isn't taken for this number.
    const hits = await optedOutPeople(q, rows.map((r) => ({ phone: `+${r.msisdn}` })));
    const out = (await q.query<{ n: number }>("select messaging.screen_campaign($1, $2, $3, $4::int[]) n",
      [campaignId, from, rows[rows.length - 1].seq, [...hits].map((i) => rows[i].seq)])).rows[0].n;
    return { checked: rows.length, out };
  });
}

/**
 * Scheduled job (every tick, after STOP replies are recorded): checks the next ten minutes of each running campaign's
 * sending against the shared opt-out list, so anyone who opted out since the upload, from any business, is left out
 * and not charged (marketing rule 6). Every tick starts again from the first waiting number, so a campaign held
 * overnight or scheduled weeks ahead is checked fresh. One campaign failing never holds back the others; the gateway
 * simply waits for it, and an alert is raised.
 */
export async function screenCampaignOptOuts(): Promise<{ campaigns: number; optedOut: number; failed: number }> {
  const due = await withPlatform({ userId: SYSTEM_USER_ID }, async (q) =>
    (await q.query<{ id: string; tenant_id: string; speed: number }>("select id, tenant_id, speed from messaging.campaigns_to_screen()")).rows);
  let optedOut = 0, failed = 0, budget = SCREEN_TICK, done = 0;
  for (const c of due) {
    if (budget <= 0) break; // the rest wait for the next tick, longest-unchecked first
    try {
      const r = await screenCampaign(c.tenant_id, c.id, Math.min(budget, windowFor(c.speed)));
      optedOut += r.out; budget -= r.checked; done++;
    } catch { failed++; }
  }
  if (failed) {
    await withPlatform({ userId: SYSTEM_USER_ID }, (q) => raiseAlert(q, { kind: "sms", severity: "high", ref: "sms-optout-screen", again: true,
      label: "SMS campaigns waiting for their opt-out check", summary: `${failed} running ${failed === 1 ? "campaign" : "campaigns"} couldn't be checked against the opt-out list, so the gateway is holding them.` }));
  }
  return { campaigns: done, optedOut, failed };
}

/**
 * Checks the first numbers right after a start or resume, so sending begins at once instead of at the next job tick.
 * Skipped for a start more than 10 minutes away: the check must be fresh when the numbers go (S-190).
 */
async function screenNow(tenantId: string, campaignId: string): Promise<void> {
  // Best effort: if this fails the scheduled job does the same check within minutes; nothing goes out unchecked.
  try {
    const c = await withSystem(tenantId, async (q) => (await q.query<{ soon: boolean; speed: number }>(
      `select start_at <= now() + interval '10 minutes' soon, least(per_minute, coalesce(platform_cap_per_minute, per_minute)) speed
         from messaging.campaigns where id = $1 and status = 'running'`, [campaignId])).rows[0]);
    if (c?.soon) await screenCampaign(tenantId, campaignId, Math.min(5000, windowFor(c.speed)));
  } catch { /* the job retries */ }
}

/**
 * The super admin pauses, resumes or stops any business's campaign (finding S-075), for example one sending
 * something it shouldn't. A business can't resume a campaign the platform paused. Resuming a campaign a content or
 * sender rule held for review releases it as reviewed (finding S-069): its messages then go out without being held.
 */
export function platformCampaignState(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asPlatform(actor, async (q) => {
    const p = z.object({ campaignId: uuid, action: z.enum(["pause", "resume", "stop"]), reason: z.string().trim().min(1).max(300) }).strict().safeParse(input);
    if (!p.success) return fail("Say why, so the business can be told.", "reason");
    const c = (await q.query<{ tenant_id: string; status_reason: string | null }>("select tenant_id, status_reason from messaging.platform_campaign_info($1)", [p.data.campaignId])).rows[0];
    if (!c) return fail("That campaign wasn't found.");
    const ok1 = (await q.query<{ ok: boolean }>("select messaging.set_campaign_state($1, $2) ok", [p.data.campaignId, p.data.action])).rows[0].ok;
    if (!ok1) return fail("The campaign can't be changed that way now. Refresh to see its state.");
    await audit(q, { tenantId: c.tenant_id, action: `sms.campaign_platform_${p.data.action}`, targetType: "sms_campaign", targetId: p.data.campaignId,
      reason: p.data.reason, ...meta4(meta), metadata: { reviewed: p.data.action === "resume" && c.status_reason === "review" } });
    return done(p.data.action === "pause" ? "Campaign paused." : p.data.action === "resume" ? "Campaign resumed." : "Campaign stopped.", undefined);
  });
}

const Limits = z.object({
  tenantId: uuid,
  perMinute: z.number().int().min(1).max(60_000),
  maxRunning: z.number().int().min(0).max(100),
  maxDrafts: z.number().int().min(0).max(1000),
  maxWaiting: z.number().int().min(0).max(50_000_000),
}).strict();

/** Sets a business's campaign limits (super admin): top speed, campaigns running at once, drafts and numbers waiting. */
export function setCampaignLimits(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asPlatform(actor, async (q) => {
    const p = Limits.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the limits.", p.error.issues[0]?.path.join("."));
    await q.query(`insert into messaging.campaign_limits(tenant_id, per_minute, max_running, max_drafts, max_waiting, updated_by)
      values ($1,$2,$3,$4,$5,$6) on conflict (tenant_id) do update set per_minute = excluded.per_minute, max_running = excluded.max_running,
      max_drafts = excluded.max_drafts, max_waiting = excluded.max_waiting, updated_by = excluded.updated_by, updated_at = now()`,
      [p.data.tenantId, p.data.perMinute, p.data.maxRunning, p.data.maxDrafts, p.data.maxWaiting, actor.userId]);
    await audit(q, { tenantId: p.data.tenantId, action: "sms.campaign_limits_set", targetType: "tenant", targetId: p.data.tenantId, ...meta4(meta),
      metadata: { perMinute: p.data.perMinute, maxRunning: p.data.maxRunning, maxDrafts: p.data.maxDrafts, maxWaiting: p.data.maxWaiting } });
    return done("Limits saved.", undefined);
  });
}

/** The business's campaigns, newest first. */
export function listCampaigns(actor: Actor): Promise<CampaignView[]> {
  return asBusiness(actor, "sms.send", async (q) => (await q.query(`select ${CAMPAIGN_COLS} from messaging.campaigns order by created_at desc limit 100`)).rows.map(toCampaign));
}

/** One of the business's campaigns by id, or null (another business's id is hidden by row-level security). */
export function getCampaign(actor: Actor, id: string): Promise<CampaignView | null> {
  return asBusiness(actor, "sms.send", async (q) => {
    if (!uuid.safeParse(id).success) return null;
    const r = (await q.query(`select ${CAMPAIGN_COLS} from messaging.campaigns where id = $1`, [id])).rows[0];
    return r ? toCampaign(r) : null;
  });
}

// ---------- Sender names ----------

const SenderReq = z.object({
  sender: z.string().trim().regex(/^([A-Za-z0-9 .&-]{1,11}|[0-9]{3,15})$/, "Use up to 11 letters, digits, spaces or . & - (or a number of up to 15 digits)."),
  country: z.string().regex(/^[A-Z]{2}$/).default("NG"),
  /** Asks to send transactional messages (alerts, receipts) from it too; approved only after its documents are checked. */
  wantsTransactional: z.boolean().optional(),
}).strict();

/**
 * Documents the super admin can check before a sender name may send transactional messages (owner, 13 Dec 2026). A
 * company registration and a letter authorising the name are the minimum; the database holds the same rule.
 */
export const SENDER_DOCUMENTS = ["company_registration", "sender_authorisation", "telco_approval", "sample_messages", "regulator_licence"] as const;
const REQUIRED_DOCUMENTS = ["company_registration", "sender_authorisation"] as const;
const Documents = z.array(z.enum(SENDER_DOCUMENTS)).max(SENDER_DOCUMENTS.length)
  .refine((d) => new Set(d).size === d.length, "List each document once.");
const missingDocs = (d: readonly string[]) => REQUIRED_DOCUMENTS.filter((r) => !d.includes(r));

/** Asks to use a sender name in a country. The super admin decides; nobody decides their own request. */
export function requestSenderId(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ id: string }>> {
  return asBusiness(actor, "sms.manage", async (q, tenantId) => {
    const p = SenderReq.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the sender name.", "sender");
    // Generic names ("Info", "Customer Service") are refused by networks under Ofcom's 2026 rules and let anyone pass
    // as anyone (IND-022), so they are refused here before anyone reviews them.
    const generic = genericSenderProblem(p.data.sender);
    if (generic) return fail(generic, "sender");
    const row = (await q.query<{ id: string }>(`insert into messaging.sender_ids(tenant_id, sender, country, requested_by, wants_transactional) values ($1,$2,$3,$4,$5)
      on conflict (tenant_id, country, sender) do nothing returning id`, [tenantId, p.data.sender, p.data.country, actor.userId, p.data.wantsTransactional ?? false])).rows[0];
    if (!row) return fail("You've already asked for that sender name in that country.", "sender");
    await audit(q, { action: "sms.sender_requested", targetType: "sender_id", targetId: row.id, ...meta4(meta), metadata: p.data });
    return done("Request sent. We'll check it and tell you when it's approved, usually within a day.", { id: row.id });
  });
}

/**
 * Approves or refuses a sender name request (super admin), with a note the business sees. Approving it for
 * transactional messages too needs the documents checked (`documents`), at least a company registration and a letter
 * authorising the name (owner, 13 Dec 2026).
 */
export function decideSenderId(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asPlatform(actor, async (q) => {
    const p = z.object({ senderId: uuid, approve: z.boolean(), note: z.string().trim().max(300).optional(),
      transactional: z.boolean().optional(), documents: Documents.optional() }).strict().safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "That request wasn't found.", p.error.issues[0]?.path.join("."));
    if (!p.data.approve && !p.data.note) return fail("Say why it's refused, so the business knows what to change.", "note");
    // The business reads this note word for word (Sender IDs page), so it must never name a partner (rule 4, S-183).
    if (p.data.note && (await q.query("select 1 from messaging.partners where length(name) >= 3 and strpos(lower($1), lower(name)) > 0 limit 1", [p.data.note])).rowCount)
      return fail("The business reads this note, so leave out the partner's name.", "note");
    const txn = p.data.approve && p.data.transactional === true;
    const docs = p.data.documents ?? [];
    if (txn && missingDocs(docs).length) return fail("Check the company registration and the letter authorising the name before allowing transactional messages.", "documents");
    if (p.data.approve) {
      // A name that is (or only looks like) another business's protected name can't be approved (IND-022: MEF
      // registry and Ofcom's look-alike rule, "0fcom" for "ofcom").
      const req = (await q.query<{ tenant_id: string; sender: string }>("select tenant_id, sender from messaging.sender_ids where id = $1", [p.data.senderId])).rows[0];
      // Names asked for before the generic-name rule are checked again here (S-359).
      const generic = req && genericSenderProblem(req.sender);
      if (generic) return fail(`Refuse this name: ${generic.charAt(0).toLowerCase()}${generic.slice(1)}`);
      const like = req && await lookalikeOfProtected(q, req.sender, req.tenant_id);
      if (like) return fail(`This name looks like "${like}", which another business protects. Refuse it, or ask for their letter of authorisation.`);
    }
    const row = (await q.query<{ tenant_id: string; requested_by: string | null; sender: string }>(
      `update messaging.sender_ids set status = $2, note = $3, decided_by = $4, decided_at = now(),
         transactional = $5, documents = $6, transactional_by = case when $5 then $4::uuid end, transactional_at = case when $5 then now() end
       where id = $1 and status = 'requested' returning tenant_id, requested_by, sender`,
      [p.data.senderId, p.data.approve ? "approved" : "refused", p.data.note ?? null, actor.userId, txn, txn ? docs : []])).rows[0];
    if (!row) return fail("That request wasn't found or was already decided.");
    // Belt and braces: platform staff never belong to a business, but nobody decides a request they made themselves.
    if (row.requested_by === actor.userId) throw new Error("decideSenderId: a person can't decide their own request");
    await audit(q, { tenantId: row.tenant_id, action: p.data.approve ? "sms.sender_approved" : "sms.sender_refused", targetType: "sender_id",
      targetId: p.data.senderId, ...meta4(meta), metadata: { sender: row.sender, transactional: txn, documents: txn ? docs : [] } });
    return done(p.data.approve ? "Sender name approved." : "Sender name refused.", undefined);
  });
}

/**
 * Allows or stops transactional messages from an approved sender name (super admin), for example once its documents
 * arrive, or when its authorisation lapses. Allowing needs the documents checked; stopping needs a reason the business
 * sees. Takes effect on the next message: the gateway's database check refuses it otherwise.
 */
export function setSenderTransactional(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asPlatform(actor, async (q) => {
    const p = z.object({ senderId: uuid, transactional: z.boolean(), documents: Documents.optional(), note: z.string().trim().max(300).optional() })
      .strict().safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the details.", p.error.issues[0]?.path.join("."));
    const d = p.data;
    const docs = d.documents ?? [];
    if (d.transactional && missingDocs(docs).length) return fail("Check the company registration and the letter authorising the name first.", "documents");
    if (!d.transactional && !d.note) return fail("Say why, so the business knows what to send.", "note");
    const row = (await q.query<{ tenant_id: string; sender: string; was: boolean }>(
      `update messaging.sender_ids s set transactional = $2, documents = $3, note = coalesce($4, s.note),
         transactional_by = $5, transactional_at = now()
       from (select id, transactional was from messaging.sender_ids where id = $1 for update) old
       where s.id = old.id and s.status = 'approved' returning s.tenant_id, s.sender, old.was`,
      [d.senderId, d.transactional, d.transactional ? docs : [], d.note ?? null, actor.userId])).rows[0];
    if (!row) return fail("Only an approved sender name can send transactional messages.");
    const held = d.transactional ? 0 : (await q.query<{ n: number }>("select messaging.hold_transactional($1, $2) n", [row.tenant_id, row.sender])).rows[0].n;
    await audit(q, { tenantId: row.tenant_id, action: d.transactional ? "sms.sender_transactional_allowed" : "sms.sender_transactional_stopped",
      targetType: "sender_id", targetId: d.senderId, ...meta4(meta),
      metadata: { sender: row.sender, was: row.was, documents: d.transactional ? docs : [], note: d.note ?? null, held } });
    return done(d.transactional ? "Transactional messages allowed." : "Transactional messages stopped.", undefined);
  });
}

/**
 * Turns transactional messages on or off for one business (super admin; the owner's decision on finding S-067). Off
 * by default. Turning it on needs a note of what was checked; turning it off needs a reason. Takes effect on the next
 * message: the gateway's database check refuses transactional messages from a business that is off.
 */
export function setBusinessTransactional(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asPlatform(actor, async (q) => {
    const p = z.object({ tenantId: uuid, enabled: z.boolean(), note: z.string().trim().min(1, "Say what you checked, or why.").max(300) }).strict().safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the details.", p.error.issues[0]?.path.join("."));
    const d = p.data;
    const changed = d.enabled
      ? (await q.query("insert into messaging.transactional_businesses(tenant_id, note, enabled_by) values ($1,$2,$3) on conflict do nothing", [d.tenantId, d.note, actor.userId])).rowCount
      : (await q.query("delete from messaging.transactional_businesses where tenant_id = $1", [d.tenantId])).rowCount;
    if (!changed) return fail(d.enabled ? "Transactional messages are already on for that business." : "Transactional messages are already off for that business.");
    // Turning it off also holds what is waiting to go, in the same transaction (finding S-136).
    const held = d.enabled ? 0 : (await q.query<{ n: number }>("select messaging.hold_transactional($1, null) n", [d.tenantId])).rows[0].n;
    await audit(q, { tenantId: d.tenantId, action: d.enabled ? "sms.transactional_enabled" : "sms.transactional_disabled",
      targetType: "tenant", targetId: d.tenantId, ...meta4(meta), metadata: { note: d.note, held } });
    return done(d.enabled ? "Transactional messages turned on." : "Transactional messages turned off.", undefined);
  });
}

// ---------- Prices (super admin) ----------

const Rate = z.object({
  country: z.string().regex(/^[A-Z]{2}$/, "Use a two-letter country code, like NG."),
  network: z.string().regex(/^([a-z0-9_]{1,20}|\*)$/, "Use a network key like mtn, or * for every network."),
  class: z.enum([...CLASSES, "*"]),
  // µcr per part (1 credit = 1,000,000). Integers only: money is never a float (sms/guidelines/billing.md).
  priceUcr: z.number().int().positive().max(1_000_000_000),
  tenantId: uuid.optional(),
  // A shared plan's price line (step 10d); a line is for one business, one plan, or the whole platform.
  planId: uuid.optional(),
  startsAt: z.coerce.date().optional(),
}).strict().refine((r) => !(r.tenantId && r.planId), { message: "Set a price for one business or one plan, not both.", path: ["planId"] });

/**
 * Publishes a sell price per part from a date (now by default), for the platform, one shared plan or one business.
 * Messages accepted before then keep their price. The order (messaging.price_for): the business's own price, then its
 * plan's, then the platform's; within each, exact network and class before '*', then the newest that has started.
 */
export function publishRate(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ id: string }>> {
  return asPlatform(actor, async (q) => {
    const p = Rate.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the price.", p.error.issues[0]?.path.join("."));
    // A price from the past would change what messages already charged "should" have cost; a minute's grace covers
    // clock drift between the browser and the server (sms/guidelines/billing.md rule 9, finding S-126).
    if (p.data.startsAt && p.data.startsAt.getTime() < Date.now() - 60_000) return fail("Choose a start time from now on. Past prices can't be changed.", "startsAt");
    let reaches = p.data.tenantId ? 1 : null;
    if (p.data.planId) {
      // Share-locked, so the plan can't be retired between this check and the insert (S-124; the database checks too).
      const plan = (await q.query<{ archived_at: Date | null }>("select archived_at from messaging.price_plans where id = $1 for share", [p.data.planId])).rows[0];
      if (!plan) return fail("That price plan wasn't found.", "planId");
      if (plan.archived_at) return fail("That price plan is retired. Bring it back or use another plan.", "planId");
      reaches = (await q.query<{ n: number }>("select count(*)::int n from messaging.tenant_price_plans where plan_id = $1", [p.data.planId])).rows[0].n;
    }
    const row = (await q.query<{ id: string }>(`insert into messaging.rate_cards(tenant_id, plan_id, country, network, class, price_ucr, starts_at, created_by)
      values ($1,$2,$3,$4,$5,$6,coalesce($7, now()),$8) returning id::text`,
      [p.data.tenantId ?? null, p.data.planId ?? null, p.data.country, p.data.network, p.data.class, p.data.priceUcr, p.data.startsAt ?? null, actor.userId])).rows[0];
    await audit(q, { tenantId: p.data.tenantId ?? null, action: "sms.rate_published", targetType: "rate_card", targetId: row.id, ...meta4(meta),
      metadata: { country: p.data.country, network: p.data.network, class: p.data.class, priceUcr: p.data.priceUcr, planId: p.data.planId ?? null,
        startsAt: (p.data.startsAt ?? new Date()).toISOString(), businessesReached: reaches } });
    return done("Price published.", { id: row.id });
  });
}

// ---------- Shared price plans (step 10d, sms/design/lessons-from-current-platform.md "Packages") ----------

/** A shared price plan as the super admin sees it: how many businesses are on it and how many price lines it has. */
/** lines counts countries, networks and classes the plan prices (each with its history), matching pricePlanPrices' rows in force. */
export type PricePlan = { id: string; name: string; note: string | null; archived: boolean; businesses: number; lines: number; createdAt: Date };

/** Every price plan, live ones first (super admin). */
export function listPricePlans(actor: Actor): Promise<PricePlan[]> {
  return asPlatform(actor, async (q) => (await q.query<{ id: string; name: string; note: string | null; archived_at: Date | null; businesses: number; lines: number; created_at: Date }>(
    `select p.id, p.name, p.note, p.archived_at, p.created_at,
            (select count(*)::int from messaging.tenant_price_plans t where t.plan_id = p.id) businesses,
            (select count(distinct (r.country, r.network, r.class))::int from messaging.rate_cards r where r.plan_id = p.id) lines
       from messaging.price_plans p order by (p.archived_at is not null), lower(p.name) limit 500`)).rows
    .map((r) => ({ id: r.id, name: r.name, note: r.note, archived: r.archived_at !== null, businesses: r.businesses, lines: r.lines, createdAt: r.created_at })));
}

const PlanInput = z.object({
  id: uuid.optional(),
  name: z.string().trim().min(1, "Give the plan a name.").max(60, "Keep the name to 60 characters."),
  note: z.string().trim().max(300, "Keep the note to 300 characters.").optional(),
}).strict();

/** Makes a price plan, or renames one (super admin, audited). Names are unique among live plans. */
export function savePricePlan(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ id: string }>> {
  return asPlatform(actor, async (q) => {
    const p = PlanInput.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the plan.", p.error.issues[0]?.path.join("."));
    const taken = (await q.query("select 1 from messaging.price_plans where lower(name) = lower($1) and archived_at is null and id is distinct from $2",
      [p.data.name, p.data.id ?? null])).rowCount;
    if (taken) return fail("A live plan already has that name. Choose another.", "name");
    let id = p.data.id;
    let was: { name: string; note: string | null } | null = null;
    // A save point, so a name taken by a save at the same moment (the unique index) is a plain message, not an error.
    await q.query("savepoint plan_save");
    try {
      if (id) {
        was = (await q.query<{ name: string; note: string | null }>("select name, note from messaging.price_plans where id = $1 for update", [id])).rows[0] ?? null;
        if (!was) return fail("That price plan wasn't found.");
        await q.query("update messaging.price_plans set name = $2, note = $3, updated_at = now() where id = $1", [id, p.data.name, p.data.note ?? null]);
      } else {
        id = (await q.query<{ id: string }>("insert into messaging.price_plans(name, note, created_by) values ($1, $2, $3) returning id",
          [p.data.name, p.data.note ?? null, actor.userId])).rows[0].id;
      }
    } catch (e) {
      if ((e as { code?: string }).code !== "23505") throw e;
      await q.query("rollback to savepoint plan_save");
      return fail("A live plan already has that name. Choose another.", "name");
    }
    await audit(q, { action: p.data.id ? "sms.price_plan_changed" : "sms.price_plan_created", targetType: "sms_price_plan", targetId: id, ...meta4(meta),
      metadata: { was, now: { name: p.data.name, note: p.data.note ?? null } } });
    return done(p.data.id ? "Plan saved." : "Plan made. Add its prices next.", { id });
  });
}

/**
 * Retires a plan, or brings it back (super admin, audited). A plan with businesses on it can't be retired: move them
 * first, so nobody's prices change without someone choosing it.
 */
export function retirePricePlan(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asPlatform(actor, async (q) => {
    const p = z.object({ planId: uuid, retire: z.boolean() }).strict().safeParse(input);
    if (!p.success) return fail("Choose a plan.", "planId");
    const plan = (await q.query<{ name: string; archived_at: Date | null }>("select name, archived_at from messaging.price_plans where id = $1 for update", [p.data.planId])).rows[0];
    if (!plan) return fail("That price plan wasn't found.");
    if (p.data.retire) {
      const on = (await q.query<{ n: number }>("select count(*)::int n from messaging.tenant_price_plans where plan_id = $1", [p.data.planId])).rows[0].n;
      if (on) return fail(`${on} business(es) are on this plan. Move them to another plan first.`);
    } else if ((await q.query("select 1 from messaging.price_plans where lower(name) = lower($1) and archived_at is null and id <> $2", [plan.name, p.data.planId])).rowCount) {
      return fail("A live plan already has this name. Rename that one first.");
    }
    await q.query("update messaging.price_plans set archived_at = $2, updated_at = now() where id = $1", [p.data.planId, p.data.retire ? new Date() : null]);
    await audit(q, { action: p.data.retire ? "sms.price_plan_retired" : "sms.price_plan_restored", targetType: "sms_price_plan", targetId: p.data.planId, ...meta4(meta),
      metadata: { name: plan.name, wasRetiredAt: plan.archived_at?.toISOString() ?? null } });
    return done(p.data.retire ? "Plan retired." : "Plan brought back.", undefined);
  });
}

/**
 * Puts a business on a plan, or takes it off (planId null: platform prices and its own overrides only). Super admin
 * only, audited against the business with the plan before and after, because it changes what the business pays.
 */
export function setBusinessPricePlan(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asPlatform(actor, async (q) => {
    const p = z.object({ tenantId: uuid, planId: uuid.nullable() }).strict().safeParse(input);
    if (!p.success) return fail("Choose a business and a plan.", "planId");
    if (!(await getTenant(q, p.data.tenantId))) return fail("That business wasn't found.", "tenantId");
    // One move per business at a time, so two moves at once can't both record the same plan as the one before (S-124).
    await q.query("select pg_advisory_xact_lock(hashtextextended('sms-price-plan:' || $1, 0))", [p.data.tenantId]);
    if (p.data.planId) {
      // Share-locked against a retire at the same moment (the database refuses a retired plan too).
      const plan = (await q.query<{ archived_at: Date | null }>("select archived_at from messaging.price_plans where id = $1 for share", [p.data.planId])).rows[0];
      if (!plan) return fail("That price plan wasn't found.", "planId");
      if (plan.archived_at) return fail("That price plan is retired. Choose a live plan.", "planId");
    }
    const was = (await q.query<{ plan_id: string }>("select plan_id from messaging.tenant_price_plans where tenant_id = $1 for update", [p.data.tenantId])).rows[0]?.plan_id ?? null;
    if (p.data.planId) {
      await q.query(`insert into messaging.tenant_price_plans(tenant_id, plan_id, set_by) values ($1, $2, $3)
        on conflict (tenant_id) do update set plan_id = excluded.plan_id, set_by = excluded.set_by, set_at = now()`, [p.data.tenantId, p.data.planId, actor.userId]);
    } else {
      await q.query("delete from messaging.tenant_price_plans where tenant_id = $1", [p.data.tenantId]);
    }
    // The business is the target: its prices changed. Applies to messages accepted from now on (no back-dating).
    await audit(q, { tenantId: p.data.tenantId, action: "sms.price_plan_assigned", targetType: "tenant", targetId: p.data.tenantId,
      ...meta4(meta), metadata: { was, now: p.data.planId } });
    return done(p.data.planId ? "Business moved to the plan. New prices apply to messages from now on." : "Business taken off its plan.", undefined);
  });
}

/**
 * A plan's price lines: the one in force now per country, network and class, plus every line scheduled to start
 * later (scheduled: true), so a wrong future price can be seen before it charges anyone (finding S-126). Super admin.
 */
export function pricePlanPrices(actor: Actor, input: unknown): Promise<Result<{ country: string; network: string; class: string; priceUcr: number; startsAt: Date; scheduled: boolean }[]>> {
  return asPlatform(actor, async (q) => {
    const p = z.object({ planId: uuid }).strict().safeParse(input);
    if (!p.success) return fail("Choose a plan.", "planId");
    const rows = (await q.query<{ country: string; network: string; class: string; price_ucr: string; starts_at: Date; scheduled: boolean }>(
      `(select distinct on (country, network, class) country, network, class, price_ucr::text, starts_at, false scheduled
          from messaging.rate_cards where plan_id = $1 and starts_at <= now()
         order by country, network, class, starts_at desc, id desc)
       union all
       (select country, network, class, price_ucr::text, starts_at, true from messaging.rate_cards where plan_id = $1 and starts_at > now())
       order by country, network, class, starts_at limit 2000`, [p.data.planId])).rows;
    return done("", rows.map((r) => ({ country: r.country, network: r.network, class: r.class, priceUcr: Number(r.price_ucr), startsAt: r.starts_at, scheduled: r.scheduled })));
  });
}

/** The price per part a business would pay now, in µcr, or null if none is set (the gateway refuses such messages). */
export function priceFor(actor: Actor, input: { country: string; network: string; class: (typeof CLASSES)[number] }): Promise<number | null> {
  return asBusiness(actor, "sms.send", async (q) => {
    const r = (await q.query<{ p: string | null }>("select messaging.my_price($1,$2,$3)::text p", [input.country, input.network, input.class])).rows[0];
    return r.p === null ? null : Number(r.p);
  });
}

/** Networks the Send SMS page estimates for, in the order it lists them: Nigeria's four and any other number. */
export const SEND_NETWORKS = ["mtn", "airtel", "glo", "9mobile", "other"] as const;

/** The business's price per part on each Nigerian network, by class, in µcr; null where it has none (not sent). */
export type SendPrices = Record<"marketing" | "transactional", Record<string, number | null>>;

/**
 * Prices for the Send SMS page's live estimate (owner, 22 Dec 2026: "this should have a breakdown of network and cost"),
 * so the count and cost per network show while numbers are typed, before a draft is saved. One query, the business's
 * own prices only (my_price runs as the signed-in business). The check before Send still uses the server's figures.
 */
export function mySendPrices(actor: Actor): Promise<SendPrices> {
  return asBusiness(actor, "sms.send", async (q) => {
    const rows = (await q.query<{ class: "marketing" | "transactional"; network: string; p: string | null }>(
      `select c.class, n.network, messaging.my_price('NG', n.network, c.class)::text p
         from unnest($1::text[]) n(network) cross join unnest(array['marketing', 'transactional']) c(class)`, [[...SEND_NETWORKS]])).rows;
    const out: SendPrices = { marketing: {}, transactional: {} };
    for (const r of rows) out[r.class][r.network] = r.p === null ? null : Number(r.p);
    return out;
  });
}

// ---------- Messages ----------

/**
 * Cancels one of the business's messages that hasn't gone yet (scheduled or queued). The charge stands: refunds are
 * the super admin's, by hand (sms/design/money.md). Goes through messaging.cancel_message(), because the app may not
 * change a message's status directly (finding S-023).
 */
export function cancelMessage(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asBusiness(actor, "sms.send", async (q) => {
    const p = z.object({ messageId: z.number().int().positive() }).strict().safeParse(input);
    if (!p.success) return fail("That message wasn't found.");
    const done1 = (await q.query<{ ok: boolean }>("select messaging.cancel_message($1) ok", [p.data.messageId])).rows[0].ok;
    if (!done1) return fail("That message has already gone, or wasn't found, so it can't be cancelled.");
    await audit(q, { action: "sms.message_cancelled", targetType: "sms_message", targetId: String(p.data.messageId), ...meta4(meta) });
    return done("Message cancelled. It won't be sent.", undefined);
  });
}

/**
 * Releases or refuses a message a content rule held for review (super admin; finding S-033). Released messages go back
 * in the queue and the gateway's sweep sends them within a minute; refused ones are marked rejected and keep their
 * charge (refunds are manual, sms/design/money.md). Goes through messaging.decide_held(), since the app may not
 * change a message's status directly (finding S-023).
 */
export function decideHeldMessage(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asPlatform(actor, async (q) => {
    const p = z.object({ messageId: z.number().int().positive(), release: z.boolean() }).strict().safeParse(input);
    if (!p.success) return fail("That message wasn't found.");
    const ok = (await q.query<{ ok: boolean }>("select messaging.decide_held($1, $2) ok", [p.data.messageId, p.data.release])).rows[0].ok;
    if (!ok) return fail("That message isn't waiting for review any more.");
    await audit(q, { action: p.data.release ? "sms.held_released" : "sms.held_refused", targetType: "sms_message",
      targetId: String(p.data.messageId), ...meta4(meta) });
    return done(p.data.release ? "Message released. It will go out within a minute." : "Message refused. It won't be sent.", undefined);
  });
}

// ---------- Partners and routes (super admin) ----------

/**
 * The key partner credentials are encrypted with. Its own key, not the platform vault key, because the SMS gateway
 * must decrypt them and the internet-facing gateway must never hold the key to every other provider's secrets
 * (as finding S-034).
 */
function partnerKey(): Buffer {
  const k = process.env.SMS_PARTNER_KEY;
  if (!k) throw new Error("SMS_PARTNER_KEY is not set");
  const key = Buffer.from(k, "base64");
  if (key.length !== 32) throw new Error("SMS_PARTNER_KEY must be 32 bytes, base64");
  return key;
}

const Partner = z.object({
  partnerId: uuid.optional(),
  name: z.string().trim().min(1, "Give the partner a name.").max(60),
  /** smpp, or http for a partner that only offers an HTTP API (migration 0107, http-partners.ts). */
  kind: z.enum(["smpp", "http"]).default("smpp"),
  host: z.string().trim().regex(/^[A-Za-z0-9.-]{1,253}$/, "Use a host name or IPv4 address, without a port."),
  // Ports below 1024 are other services (mail, web, databases); no partner uses them for SMPP (finding S-045). HTTPS
  // partners use 443, the one exception, checked below and in the database.
  port: z.number().int().min(1, "Use the partner's port.").max(65535),
  tls: z.boolean(),
  /** Reached over a private line or VPN instead of TLS (finding S-044). Defaults to off. */
  privateLink: z.boolean().default(false),
  /** How report ids relate to submit ids at this partner (finding S-042). Ask the partner; most are "same". */
  reportIdFormat: z.enum(["same", "dec_to_hex", "hex_to_dec"]).default("same"),
  /** SMPP system id (up to 15), or an HTTP partner's account or username (up to 100, may be empty). */
  systemId: z.string().trim().max(100).default(""),
  /** How to talk to an HTTP partner (HttpProfile); required for kind http, refused for SMPP. */
  httpProfile: z.unknown().optional(),
  binds: z.number().int().min(1).max(20),
  tps: z.number().int().min(1).max(5000),
  windowSize: z.number().int().min(1).max(500),
  currency: z.string().regex(/^[A-Z]{3}$/, "Use a three-letter currency code, like NGN."),
  status: z.enum(["active", "paused", "demoted"]),
  /**
   * Which licence the partner holds for the traffic it carries (migration 0108, IND-022): Nigeria's 2025 framework lets
   * traffic from abroad reach networks only through a licensed international aggregator, so we must know which is which.
   */
  licenceKind: z.enum(["unknown", "network", "domestic_aggregator", "international_aggregator", "other"]).optional(),
  licenceRef: z.string().trim().max(100).optional(),
  /** When the licence runs out (YYYY-MM-DD); alerted 30 days before. */
  licenceExpires: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2027-06-30.").optional(),
}).strict().superRefine((d, ctx) => {
  if (d.kind === "smpp") {
    if (d.port < 1024) ctx.addIssue({ code: "custom", path: ["port"], message: "Use the partner's SMPP port (1024 or above)." });
    if (!d.systemId) ctx.addIssue({ code: "custom", path: ["systemId"], message: "Enter the SMPP system id the partner gave you." });
    if (d.systemId.length > 15) ctx.addIssue({ code: "custom", path: ["systemId"], message: "SMPP system ids are at most 15 characters." });
    if (d.httpProfile !== undefined) ctx.addIssue({ code: "custom", path: ["httpProfile"], message: "SMPP partners have no HTTP settings." });
  } else {
    if (d.port !== 443 && d.port < 1024) ctx.addIssue({ code: "custom", path: ["port"], message: "Use 443, or the partner's own port of 1024 or above." });
    // API keys travel in every request, so an HTTP partner always needs TLS or a private line (S-044).
    if (!d.tls && !d.privateLink) ctx.addIssue({ code: "custom", path: ["tls"], message: "HTTP partners need TLS (https), or a private line." });
  }
});

/**
 * Adds or changes a partner we send through (super admin). The password is set separately with setPartnerPassword,
 * so editing a partner never shows or resends it. A new partner starts paused until its password is set.
 */
export function savePartner(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ id: string }>> {
  return asPlatform(actor, async (q) => {
    const p = Partner.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the partner's details.", p.error.issues[0]?.path.join("."));
    const d = p.data;
    let profile: HttpProfileT | null = null;
    if (d.kind === "http") {
      const h = HttpProfile.safeParse(d.httpProfile ?? {});
      if (!h.success) return fail(h.error.issues[0]?.message ?? "Check the HTTP settings.", ["httpProfile", ...(h.error.issues[0]?.path ?? [])].join("."));
      profile = h.data;
    }
    const args = [d.name, d.kind, d.host, d.port, d.tls, d.systemId || null, d.binds, d.tps, d.windowSize, d.currency, d.privateLink, d.reportIdFormat,
      profile ? JSON.stringify(profile) : null];
    let row: { id: string } | undefined;
    let passwordCleared = false;
    // The status before this save, in the audit entry: a form opened before an automatic demotion and saved after it
    // puts the partner back, and the log must show that (S-104).
    let wasStatus: string | null = null;
    if (d.partnerId) {
      const was = (await q.query<{ host: string; port: number; tls: boolean; private_link: boolean; system_id: string | null; status: string; kind: string;
        http_profile: HttpProfileT | null }>(
        "select host, port, tls, private_link, system_id, status, kind, http_profile from messaging.partners where id = $1 for update", [d.partnerId])).rows[0];
      if (!was) return fail("That partner wasn't found.");
      // A partner's kind is fixed: its password or key means something else on the other kind.
      if (was.kind !== d.kind) return fail("A partner can't change between SMPP and HTTP. Add it again as a new partner.", "kind");
      wasStatus = was.status;
      // A new address, login or weaker transport must not take the stored password with it (finding S-049): the
      // password is cleared and the partner paused until it is entered again for the new place.
      passwordCleared = was.host !== d.host || was.port !== d.port || (was.system_id ?? "") !== d.systemId || (was.tls && !d.tls)
        || (!was.private_link && d.privateLink)
        // For an HTTP partner the key also goes to a path, in a header or field: moving it there is a new place (S-348).
        || (profile !== null && was.http_profile !== null && (["path", "auth", "auth_name", "body"] as const)
          .some((k) => (was.http_profile![k] ?? null) !== (profile![k] ?? null)));
      row = (await q.query<{ id: string }>(`update messaging.partners set name=$2, kind=$3, host=$4, port=$5, tls=$6, system_id=$7, binds=$8, tps=$9,
          window_size=$10, currency=$11, private_link=$12, report_id_format=$13, http_profile=$14::jsonb,
          status = case when has_credentials and not $16 then $15 else 'paused' end,
          -- Demoted (by hand or not) keeps the first demotion time, and so does a pause, so a partner demoted, paused
          -- and then turned on again still counts as put back (S-104). Back to active clears it and starts its figures
          -- afresh, so the hours that demoted it can't demote it again at once.
          demoted_at = case when (case when has_credentials and not $16 then $15 else 'paused' end) = 'demoted' then coalesce(demoted_at, now())
                            when (case when has_credentials and not $16 then $15 else 'paused' end) = 'paused' then demoted_at
                            else null end,
          restored_at = case when demoted_at is not null and $15 = 'active' and has_credentials and not $16 then now() else restored_at end,
          -- Demoted here is by hand (no recovery trickle, S-105) unless it was already demoted automatically; a pause
          -- keeps the flag, anything else clears it. Column names on the right are the values before this update.
          demoted_by_hand = case (case when has_credentials and not $16 then $15 else 'paused' end)
                              when 'demoted' then (status <> 'demoted' or demoted_by_hand)
                              when 'paused' then demoted_by_hand else false end,
          updated_at=now()
          where id=$1 returning id::text`, [d.partnerId, ...args, d.status, passwordCleared])).rows[0];
      // Its own statement: the app may write the secret but never read it, so it can't appear in an expression.
      if (passwordCleared) await q.query("update messaging.partners set credentials_enc = null where id = $1", [d.partnerId]);
    } else {
      row = (await q.query<{ id: string }>(`insert into messaging.partners(name, kind, host, port, tls, system_id, binds, tps, window_size, currency,
          private_link, report_id_format, http_profile, status) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,'paused') returning id::text`, args)).rows[0];
    }
    if (!row) return fail("That partner wasn't found.");
    // Its own statement so the gateway's partner version (updated_at) doesn't move: a licence note never rebinds.
    // Left as stored when the caller sends no licence at all (S-360), so a save from elsewhere never wipes it.
    if (d.licenceKind !== undefined)
      await q.query("update messaging.partners set licence_kind = $2, licence_ref = $3, licence_expires = $4::date where id = $1",
        [row.id, d.licenceKind, d.licenceRef || null, d.licenceExpires ?? null]);
    await audit(q, { action: d.partnerId ? "sms.partner_changed" : "sms.partner_added", targetType: "sms_partner", targetId: row.id, ...meta4(meta),
      metadata: { name: d.name, kind: d.kind,
        // Fixed-field values are logged by name only, in case one still holds something private (S-349).
        httpProfile: profile && { ...profile, extra: Object.keys(profile.extra) }, host: d.host, port: d.port, tls: d.tls, privateLink: d.privateLink, reportIdFormat: d.reportIdFormat,
        binds: d.binds, tps: d.tps, status: d.status, wasStatus, passwordCleared,
        licence: d.licenceKind === undefined ? "unchanged" : { kind: d.licenceKind, ref: d.licenceRef ?? null, expires: d.licenceExpires ?? null } } });
    if (passwordCleared) return done("Partner saved and paused: its address or login changed, so enter its password again.", { id: row.id });
    return done(d.partnerId ? "Partner saved." : "Partner added. Set its password, then turn it on.", { id: row.id });
  });
}

/** Sets a partner's SMPP password (super admin). Stored encrypted for the gateway only; never shown again. */
export function setPartnerPassword(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asPlatform(actor, async (q) => {
    // HTTP partners' API keys can be long (some are JWTs); SMPP passwords are checked for 8 below.
    const p = z.object({ partnerId: uuid, password: z.string().min(1).max(2048) }).strict().safeParse(input);
    if (!p.success) return fail("Enter the password or API key the partner gave you.", "password");
    // Printable ASCII only, as the gateway checks it (S-352): a line break would let a key add HTTP headers of its
    // own, and anything else can't go in a header, so every message would end unclear. No real key has either.
    if (!/^[\x20-\x7e]+$/.test(p.data.password)) return fail("Paste the key on one line, using only the letters, digits and symbols the partner gave you.", "password");
    // The password alone, so the gateway needs no JSON reader to open it.
    const kind = (await q.query<{ kind: string }>("select kind from messaging.partners where id = $1", [p.data.partnerId])).rows[0]?.kind;
    if (!kind) return fail("That partner wasn't found.");
    // SMPP 3.4 carries the password as a C-octet string of at most 9 bytes with its ending zero, so 8 characters.
    // A longer one would be refused by our own SMPP library at every bind, which looks like a dead partner.
    if (kind === "smpp" && Buffer.byteLength(p.data.password, "latin1") > 8)
      return fail("SMPP passwords are at most 8 characters. Check the password the partner gave you.", "password");
    const enc = encryptSecret(p.data.password, partnerKey(), `sms-partner:${p.data.partnerId}`);
    await q.query("update messaging.partners set credentials_enc = $2, updated_at = now() where id = $1", [p.data.partnerId, enc]);
    await audit(q, { action: "sms.partner_password_set", targetType: "sms_partner", targetId: p.data.partnerId, ...meta4(meta) });
    return done("Password saved. It won't be shown again.", undefined);
  });
}

const RouteIn = z.object({
  tenantId: uuid.optional(),
  country: z.string().regex(/^[A-Z]{2}$/, "Use a two-letter country code, like NG."),
  network: z.string().regex(/^([a-z0-9_]{1,20}|\*)$/),
  class: z.enum([...CLASSES, "*"]),
  partnerIds: z.array(uuid).min(1, "Pick at least one partner.").max(10),
  weights: z.array(z.number().int().min(0).max(100)).optional(),
  /**
   * Cost-plus pricing (owner, 13 Dec 2026): one markup per partner, in route order, as a percent of that partner's
   * buying price plus a fixed µcr amount. Left out, the route is priced from the rate cards only. Never negative, so a
   * cost-plus price is never below the buying price.
   */
  /** 'listed': only the sender names in `senders` may use this route; 'any' (default): every approved name. */
  senderMode: z.enum(["any", "listed"]).optional(),
  senders: z.array(z.string().trim().min(1).max(15).regex(/^[A-Za-z0-9 .&-]+$/, "Use letters, digits, spaces or . & -")).max(500).optional(),
  markups: z.array(z.object({
    pct: z.number().min(0, "A markup can't be negative.").max(1000).multipleOf(0.01, "Use at most two decimals."),
    ucr: z.number().int().min(0, "A markup can't be negative.").max(1_000_000_000),
  }).strict()).optional(),
}).strict().refine((r) => !r.weights || r.weights.length === r.partnerIds.length, { message: "Give one weight per partner.", path: ["weights"] })
  .refine((r) => !r.markups || r.markups.length === r.partnerIds.length, { message: "Give one markup per partner.", path: ["markups"] })
  .refine((r) => r.senderMode !== "listed" || (r.senders?.length ?? 0) > 0, { message: "List at least one sender name, or allow any.", path: ["senders"] })
  .refine((r) => new Set(r.partnerIds).size === r.partnerIds.length, { message: "A partner can be on a route once.", path: ["partnerIds"] });

/**
 * Sets the ordered partner list for a country + network + class, for everyone or for one business (super admin).
 * The gateway tries partners in this order and fails over to the next (sms/design/routing-and-failover.md).
 */
export function saveRoute(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ id: string }>> {
  return asPlatform(actor, async (q) => {
    const p = RouteIn.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the route.", p.error.issues[0]?.path.join("."));
    const d = p.data;
    const known = (await q.query<{ n: number }>("select count(*)::int n from messaging.partners where id = any($1)", [d.partnerIds])).rows[0].n;
    if (known !== d.partnerIds.length) return fail("One of those partners wasn't found.", "partnerIds");
    // What the route was, for the audit entry (finding S-133): a markup change moves every price on the route.
    const before = (await q.query<{ partners: string[]; pct: string[] | null; ucr: string[] | null }>(`select partner_ids::text[] partners,
        markup_pct::text[] pct, markup_ucr::text[] ucr from messaging.routes
      where coalesce(tenant_id, '00000000-0000-0000-0000-000000000000') = coalesce($1::uuid, '00000000-0000-0000-0000-000000000000')
        and country = $2 and network = $3 and class = $4`, [d.tenantId ?? null, d.country, d.network, d.class])).rows[0] ?? null;
    // Saved with the partner list in one statement, so a markup can never sit against the wrong partner.
    const row = (await q.query<{ id: string }>(`insert into messaging.routes(tenant_id, country, network, class, partner_ids, weights, markup_pct, markup_ucr, updated_by, sender_mode)
      values ($1,$2,$3,$4,$5,$6,$7::numeric[],$8::bigint[],$9,$10)
      on conflict (coalesce(tenant_id, '00000000-0000-0000-0000-000000000000'), country, network, class)
      do update set partner_ids = excluded.partner_ids, weights = excluded.weights, markup_pct = excluded.markup_pct,
                    markup_ucr = excluded.markup_ucr, sender_mode = coalesce($11, messaging.routes.sender_mode), updated_by = excluded.updated_by, updated_at = now()
      returning id::text`, [d.tenantId ?? null, d.country, d.network, d.class, d.partnerIds, d.weights ?? null,
        d.markups?.map((m) => String(m.pct)) ?? null, d.markups?.map((m) => String(m.ucr)) ?? null, actor.userId, d.senderMode ?? "any", d.senderMode ?? null])).rows[0];
    // The route's sender list is replaced whole, in the same transaction, so a route is never briefly open to any name.
    // Left out, the saved mode and list stay as they were (finding S-137): editing partners never opens a listed route.
    const senders = [...new Set((d.senders ?? []).map((x) => x.toLowerCase()))];
    const wasSenders = (await q.query<{ s: string }>("select sender_lower s from messaging.route_senders where route_id = $1 order by 1", [row.id])).rows.map((r) => r.s);
    if (d.senderMode !== undefined) {
      await q.query("delete from messaging.route_senders where route_id = $1", [row.id]);
      if (d.senderMode === "listed") await q.query("insert into messaging.route_senders(route_id, sender_lower, added_by) select $1, unnest($2::text[]), $3", [row.id, senders, actor.userId]);
    }
    await audit(q, { tenantId: d.tenantId ?? null, action: "sms.route_saved", targetType: "sms_route", targetId: row.id, ...meta4(meta),
      metadata: { country: d.country, network: d.network, class: d.class, partners: d.partnerIds, markups: d.markups ?? null,
        senderMode: d.senderMode ?? "kept", senders: d.senderMode === undefined ? wasSenders : d.senderMode === "listed" ? senders.sort() : [], wasSenders,
        was: before && { partners: before.partners, markups: before.pct?.map((pct, i) => ({ pct: Number(pct), ucr: Number(before.ucr![i]) })) ?? null } } });
    return done("Route saved.", { id: row.id });
  });
}

/** Records what a partner charges us per part from a date, in thousandths of its currency's minor unit (super admin). */
export function publishPartnerPrice(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ id: string }>> {
  return asPlatform(actor, async (q) => {
    const p = z.object({ partnerId: uuid, country: z.string().regex(/^[A-Z]{2}$/), network: z.string().regex(/^([a-z0-9_]{1,20}|\*)$/),
      class: z.enum([...CLASSES, "*"]), costMilliMinor: z.number().int().min(0).max(1_000_000_000), startsAt: z.coerce.date().optional() })
      .strict().safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the cost.", p.error.issues[0]?.path.join("."));
    const d = p.data;
    const row = (await q.query<{ id: string }>(`insert into messaging.partner_prices(partner_id, country, network, class, cost_milli_minor, starts_at, created_by)
      values ($1,$2,$3,$4,$5,coalesce($6, now()),$7) returning id::text`,
      [d.partnerId, d.country, d.network, d.class, d.costMilliMinor, d.startsAt ?? null, actor.userId])).rows[0];
    await audit(q, { action: "sms.partner_price_published", targetType: "sms_partner", targetId: d.partnerId, ...meta4(meta),
      metadata: { country: d.country, network: d.network, class: d.class, costMilliMinor: d.costMilliMinor } });
    return done("Cost saved.", { id: row.id });
  });
}

// ---------- Cost-plus prices (owner, 13 Dec 2026) ----------

const Currency = z.string().regex(/^[A-Z]{3}$/, "Use a three-letter currency code, like USD.");

/**
 * Sets what one credit is worth to us in one currency, which turns partner buying prices into credits for cost-plus
 * prices (super admin). Use what a credit nets after card fees, not its list price, or a small markup can lose money.
 */
export function setCreditValue(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asPlatform(actor, async (q) => {
    const p = z.object({ currency: Currency, minorPerCredit: z.number().positive("Enter a value above zero.").max(1_000_000) }).strict().safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the value.", p.error.issues[0]?.path.join("."));
    const d = p.data;
    const was = (await q.query<{ currency: string; minor: string }>("select currency, minor_per_credit::text minor from messaging.credit_value")).rows[0] ?? null;
    await q.query(`insert into messaging.credit_value(id, currency, minor_per_credit, updated_by) values (true, $1, $2, $3)
      on conflict (id) do update set currency = excluded.currency, minor_per_credit = excluded.minor_per_credit,
        updated_by = excluded.updated_by, updated_at = now()`, [d.currency, String(d.minorPerCredit), actor.userId]);
    await audit(q, { action: "sms.credit_value_set", targetType: "sms_settings", targetId: "credit_value", ...meta4(meta),
      metadata: { was, now: { currency: d.currency, minor: d.minorPerCredit } } });
    return done("Credit value saved.", undefined);
  });
}

/** What one credit is worth for cost-plus prices, or null when it hasn't been set (super admin). */
export function creditValue(actor: Actor): Promise<{ currency: string; minorPerCredit: number } | null> {
  return asPlatform(actor, async (q) => {
    const r = (await q.query<{ currency: string; minor: string }>("select currency, minor_per_credit::text minor from messaging.credit_value")).rows[0];
    return r ? { currency: r.currency, minorPerCredit: Number(r.minor) } : null;
  });
}

/**
 * Records a day's exchange rate: how many units of `quote` one unit of `base` buys (super admin). Cost-plus prices
 * use the newest rate from the last 7 days; a partner with none can't be priced, so a stale rate never sets a price.
 * Saving again for the same day corrects a wrong rate (the newest counts; the old one stays for the record). A move
 * of more than 20% from the rate in use needs `confirmMove`, so a typo or an inverted rate isn't saved by accident
 * (finding S-132).
 */
export function publishFxRate(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asPlatform(actor, async (q) => {
    const p = z.object({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-12-14."), base: Currency, quote: Currency,
      rate: z.number().positive("Enter a rate above zero.").max(1e9), confirmMove: z.boolean().optional() }).strict()
      .refine((r) => r.base !== r.quote, { message: "Pick two different currencies.", path: ["quote"] }).safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the rate.", p.error.issues[0]?.path.join("."));
    const d = p.data;
    if (d.day > new Date().toISOString().slice(0, 10)) return fail("A rate can't be for a day that hasn't come yet.", "day");
    const cur = (await q.query<{ r: string | null }>("select messaging.fx($1, $2)::text r", [d.base, d.quote])).rows[0].r;
    const was = cur === null ? null : Number(cur);
    if (was !== null && Math.abs(d.rate - was) / was > 0.2 && !d.confirmMove) {
      // field "confirmMove" tells the screen to ask before saving again with confirmMove: true.
      return fail(`That is more than 20% away from the rate in use (${was}). Check it, then confirm to save it.`, "confirmMove");
    }
    await q.query("insert into messaging.fx_rates(day, base, quote, rate, published_by) values ($1,$2,$3,$4,$5)",
      [d.day, d.base, d.quote, String(d.rate), actor.userId]);
    await audit(q, { action: "sms.fx_rate_published", targetType: "sms_settings", targetId: "fx_rates", ...meta4(meta),
      metadata: { day: d.day, base: d.base, quote: d.quote, rate: d.rate, was, confirmedMove: d.confirmMove ?? false } });
    return done("Rate saved.", undefined);
  });
}

/** One partner on a route, as the price screen shows it. Money in µcr; buying price also in the partner's currency. */
export type RouteSlotPrice = {
  position: number; partnerId: string; partner: string; status: string;
  costMilliMinor: number | null; currency: string | null; costUcr: number | null;
  markupPct: number | null; markupUcr: number | null;
  /** This partner's buying price plus its markup: the price while it is the first partner that can carry. */
  sellUcr: number | null;
  /** What we keep per part if a message charged at today's price is carried by this partner instead. */
  keepUcr: number | null;
};

/**
 * Every partner on the route a business's message would take, with its buying price, markup and sell price, and what
 * we keep if a message fails over to it at today's charge (super admin). This is what lets the super admin set a
 * markup for each backup partner so failover never runs at a loss.
 */
export function routePrices(actor: Actor, input: unknown): Promise<{ routeId: string | null; chargedUcr: number | null; slots: RouteSlotPrice[] }> {
  return asPlatform(actor, async (q) => {
    const d = z.object({ tenantId: uuid.optional(), country: z.string().regex(/^[A-Z]{2}$/), network: z.string().regex(/^[a-z0-9_]{1,20}$/),
      class: z.enum(CLASSES) }).strict().parse(input);
    const t = d.tenantId ?? null;
    const route = (await q.query<{ id: string | null; charged: string | null }>(
      "select messaging.route_for_message($1,$2,$3,$4)::text id, messaging.platform_price_for($1,$2,$3,$4)::text charged", [t, d.country, d.network, d.class])).rows[0];
    if (!route.id) return { routeId: null, chargedUcr: route.charged === null ? null : Number(route.charged), slots: [] };
    const rows = (await q.query<{ pos: number; id: string; name: string; status: string; cost: string | null; currency: string | null;
      ucr: string | null; pct: string | null; fixed: string | null; sell: string | null }>(`
      select s.pos::int, p.id::text, p.name, p.status, c.cost_milli_minor::text cost, c.currency, ceil(c.cost_ucr)::bigint::text ucr,
             r.markup_pct[s.pos]::text pct, r.markup_ucr[s.pos]::text fixed,
             -- The same sum and rounding as messaging.markup_price, so the screen shows exactly what would be charged.
             ceil(c.cost_ucr * (1 + r.markup_pct[s.pos] / 100) + r.markup_ucr[s.pos])::bigint::text sell
      from messaging.routes r
      cross join lateral unnest(r.partner_ids) with ordinality s(pid, pos)
      join messaging.partners p on p.id = s.pid
      left join lateral messaging.partner_cost_ucr(p.id, $2, $3, $4) c on true
      where r.id = $1 order by s.pos`, [route.id, d.country, d.network, d.class])).rows;
    const charged = route.charged === null ? null : Number(route.charged);
    return {
      routeId: route.id, chargedUcr: charged,
      slots: rows.map((r) => {
        const n = (v: string | null) => (v === null ? null : Number(v));
        const cost = n(r.ucr);
        return {
          position: r.pos, partnerId: r.id, partner: r.name, status: r.status,
          costMilliMinor: n(r.cost), currency: r.currency, costUcr: cost,
          markupPct: n(r.pct), markupUcr: n(r.fixed), sellUcr: n(r.sell),
          keepUcr: cost !== null && charged !== null ? charged - cost : null,
        };
      }),
    };
  });
}

// ---------- Money check (step 8, sms/design/money.md) ----------

/**
 * The daily SMS money check, run by the scheduled jobs: for every business, the prices of its accepted messages must
 * equal what the gateway charged it (whole credits plus the carried fraction), less any difference the super admin
 * settled. Runs once a UTC day: the day is claimed in its own transaction first, so a check that fails or times out is
 * put on the problem list instead of running again on every tick. Each difference raises one high alert for the super
 * admin, again only if the amount changes (finding S-078); nothing is fixed automatically, because a refund or a
 * correction is a person's decision. Alerts name no numbers or texts.
 */
export async function checkSmsMoney(): Promise<{ ran: boolean; businesses: number; mismatched: number }> {
  const day = new Date().toISOString().slice(0, 10);
  const claimed = await withPlatform({ userId: SYSTEM_USER_ID }, async (q) =>
    (await q.query("insert into messaging.money_checks(day) values ($1) on conflict (day) do nothing", [day])).rowCount);
  if (!claimed) return { ran: false, businesses: 0, mismatched: 0 };
  return withPlatform({ userId: SYSTEM_USER_ID }, async (q) => {
    // It adds up two years of messages; a minute is far more than it needs, and stops it holding a connection.
    await q.query("set local statement_timeout = '60s'");
    const rows = (await q.query<{ tenant_id: string; difference_ucr: string }>("select tenant_id, difference_ucr::text from messaging.sms_money_check()")).rows;
    const businesses = (await q.query<{ n: number }>("select count(*)::int n from messaging.charge_carry")).rows[0].n;
    for (const r of rows) {
      const credits = Number(r.difference_ucr) / 1_000_000;
      const words = `${Math.abs(credits).toLocaleString("en", { maximumFractionDigits: 6 })} credit${Math.abs(credits) === 1 ? "" : "s"}`;
      await raiseAlert(q, { kind: "sms", severity: "high", tenantId: r.tenant_id, ref: `sms-money:${r.tenant_id}:${r.difference_ucr}`, label: "SMS money check",
        summary: credits < 0 ? `A business was charged ${words} more for SMS messages than they cost. Check its SMS charges, then refund or settle the difference.`
          : `A business's SMS messages cost ${words} more than it was charged. Check its SMS charges, then settle the difference.` });
    }
    await q.query("update messaging.money_checks set businesses = $2, mismatched = $3 where day = $1", [day, businesses, rows.length]);
    return { ran: true, businesses, mismatched: rows.length };
  });
}

/**
 * Settles a difference the money check found (super admin), once it has been looked into: for example a charge made
 * by hand and already refunded. Positive when the messages cost more than was charged. Audited with the reason; never
 * edited or deleted (a wrong one is undone with the opposite amount).
 */
export function settleSmsMoney(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asPlatform(actor, async (q) => {
    const p = z.object({ tenantId: uuid, ucr: z.number().int().refine((n) => n !== 0 && Math.abs(n) <= 1e12, "Enter the difference to settle."),
      reason: z.string().trim().min(1, "Say why it's settled.").max(300) }).strict().safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the amount.", p.error.issues[0]?.path.join("."));
    const row = (await q.query<{ id: string }>("insert into messaging.money_settlements(tenant_id, ucr, reason, created_by) values ($1,$2,$3,$4) returning id::text",
      [p.data.tenantId, p.data.ucr, p.data.reason, actor.userId])).rows[0];
    await audit(q, { tenantId: p.data.tenantId, action: "sms.money_settled", targetType: "tenant", targetId: p.data.tenantId, reason: p.data.reason,
      ...meta4(meta), metadata: { ucr: p.data.ucr, settlement: row.id } });
    return done("Difference settled.", undefined);
  });
}

// ---------- Partner health (step 8, sms/design/partner-connections.md) ----------

/**
 * Partner checks, every scheduled tick. Alerts come first, in their own transaction, so a slow or clashing roll-up can
 * never lose an outage alert (S-081). One open alert per partner and kind, with a ref that has no time in it, so a
 * partner that keeps dropping and coming back raises one alert, not one a tick (S-082); once a person resolves it, the
 * next outage raises a new one. Then the hourly roll-up of sent, delivered and failed messages per partner, network
 * and hour, and right after it the automatic demotion of partners below the quality bar (demoteWeakPartners).
 * Alerts are the super admin's, so they may name the partner; never a business, a number or a text.
 */
export async function checkSmsPartners(): Promise<{ rolled: number; alerts: number; demoted: number }> {
  const alerts = await withPlatform({ userId: SYSTEM_USER_ID }, async (q) => {
    await q.query("set local statement_timeout = '10s'");
    const problems = (await q.query<{ kind: "down" | "unreported" | "silent"; partner_id: string | null; partner_name: string | null; since: Date | null }>(
      "select kind, partner_id, partner_name, since from messaging.partner_problems()")).rows;
    let raised = 0;
    for (const p of problems) {
      const at = p.since ? `${p.since.toISOString().slice(0, 16).replace("T", " ")} UTC` : null;
      const alert = p.kind === "down"
        ? { ref: `partner-down:${p.partner_id}`, label: "SMS partner down",
            summary: `SMS partner ${p.partner_name} has had no working connection since ${at}. Its traffic moves to the next partner on each route, or waits.` }
        : p.kind === "unreported"
          ? { ref: `partner-unreported:${p.partner_id}`, label: "SMS partner not connected",
              summary: `The SMS gateway isn't connecting to partner ${p.partner_name}${at ? ` (last seen ${at})` : ""}. Check its address, TLS or private line, and password in the gateway's log.` }
          : { ref: "gateway-silent", label: "SMS gateway silent",
              summary: at ? `The SMS gateway hasn't reported since ${at}. Check that it is running; messages may not be going out.`
                : "The SMS gateway has never reported while partners are active. Check that it is running; messages may not be going out." };
      if (await raiseAlert(q, { kind: "sms", severity: "high", again: true, ...alert })) raised++;
    }
    // Re-sends at the hourly cap: a partner's reports have most likely stopped while it still delivers, and every
    // OTP and transactional message would be going out twice, paid twice (finding S-110).
    const [cap] = (await q.query<{ enabled: boolean; max_per_hour: number; taken: number }>(
      `select s.enabled, s.max_per_hour, (select count(*)::int from messaging.message_resends r where r.taken_at > now() - interval '1 hour') taken
         from messaging.resend_settings s`)).rows;
    if (cap?.enabled && cap.max_per_hour > 0 && cap.taken >= cap.max_per_hour
      && await raiseAlert(q, { kind: "sms", severity: "high", again: true, ref: "sms-resend-cap", label: "SMS re-sends at their limit",
        summary: `${cap.taken} SMS messages were re-sent through a second partner in the last hour, the most allowed. A partner has probably stopped sending delivery reports. Check partner health; re-sends wait until the next hour.` })) raised++;
    // A partner licence running out within 30 days (migration 0108, IND-022): carrying traffic on a lapsed licence
    // breaks Nigeria's A2P framework. One alert per partner and expiry date.
    const lapsing = (await q.query<{ id: string; name: string; expires: string }>(
      `select id::text, name, to_char(licence_expires, 'YYYY-MM-DD') expires from messaging.partners
        where status <> 'paused' and licence_expires is not null and licence_expires <= current_date + 30`)).rows;
    for (const l of lapsing)
      if (await raiseAlert(q, { kind: "sms", severity: "high", ref: `partner-licence:${l.id}:${l.expires}`, label: "SMS partner licence running out",
        summary: `SMS partner ${l.name}'s licence runs out on ${l.expires}. Get the renewed licence and update the partner, or move its routes.` })) raised++;
    return raised;
  });
  // -1 when another tick holds it or it ran within the hour. Demotion runs only after a real roll-up, in the same
  // transaction, so it reads the hour just worked out and runs about once an hour.
  const { rolled, demoted } = await withPlatform({ userId: SYSTEM_USER_ID }, async (q) => {
    await q.query("set local statement_timeout = '30s'");
    const n = (await q.query<{ n: number }>("select messaging.roll_partner_health() n")).rows[0].n;
    return { rolled: n, demoted: n < 0 ? 0 : await demoteWeakPartners(q) };
  });
  return { rolled, alerts, demoted };
}

/**
 * Acts on messaging.demote_weak_partners: each automatic demotion is audited (by the system) and raises a high alert
 * for the super admin; a demoted partner back above the bar, and a drop across every partner at once, raise alerts
 * too. Partners are never put back automatically: the super admin does that with savePartner (design "Recovery
 * trickle"). Returns how many partners were demoted.
 */
async function demoteWeakPartners(q: Queryable): Promise<number> {
  const rows = (await q.query<{ action: "demoted" | "recovered" | "all_low" | "one_business"; partner_id: string | null; partner_name: string | null;
    delivered_pct: string; answered: string; demoted_at: Date | null }>(
    "select action, partner_id, partner_name, delivered_pct::text, answered::text, demoted_at from messaging.demote_weak_partners()")).rows;
  let demoted = 0;
  for (const r of rows) {
    if (r.action === "demoted") {
      demoted++;
      await audit(q, { action: "sms.partner_demoted", targetType: "sms_partner", targetId: r.partner_id!,
        metadata: { deliveredPct: Number(r.delivered_pct), answered: Number(r.answered), automatic: true } });
      // Once per demotion: the ref carries its time, so a later demotion of the same partner alerts again.
      await raiseAlert(q, { kind: "sms", severity: "high", ref: `partner-demoted:${r.partner_id}:${r.demoted_at!.getTime()}`, label: "SMS partner demoted",
        summary: `SMS partner ${r.partner_name} delivered ${r.delivered_pct}% of ${r.answered} answered messages, below the bar, so it now comes after every healthy partner on its routes. Put it back on the partner's settings once it is fixed.` });
    } else if (r.action === "recovered") {
      await raiseAlert(q, { kind: "sms", severity: "medium", ref: `partner-recovered:${r.partner_id}:${r.demoted_at!.getTime()}`, label: "SMS partner recovered",
        summary: `Demoted SMS partner ${r.partner_name} delivered ${r.delivered_pct}% of ${r.answered} answered messages in the last hour, above the bar. Put it back on the partner's settings if you're happy it is fixed.` });
    } else if (r.action === "one_business") {
      // Once a day per partner: the figures are hourly, and the cause (one business's list) rarely changes by the hour.
      await raiseAlert(q, { kind: "sms", severity: "medium", ref: `partner-one-business:${r.partner_id}:${new Date().toISOString().slice(0, 10)}`,
        label: "SMS partner low because of one business",
        summary: `SMS partner ${r.partner_name} delivered ${r.delivered_pct}% of ${r.answered} answered messages, but most failures came from one business's messages, so it wasn't demoted. Check route failures and that business's lists.` });
    } else {
      await raiseAlert(q, { kind: "sms", severity: "high", again: true, ref: "sms-all-partners-low", label: "SMS delivery low everywhere",
        summary: `SMS partner ${r.partner_name} delivered ${r.delivered_pct}% of ${r.answered} answered messages, but the other partners on the same networks are below the bar too. That points at a network or our own side, so no partner was demoted. Check the gateway and the networks.` });
    }
  }
  return demoted;
}

const ResendSettings = z.object({
  enabled: z.boolean(),
  // At most this many messages re-sent through a second partner an hour (each costs us a second send, never the business).
  maxPerHour: z.number().int().min(0, "Use 0 to 100,000 an hour.").max(100_000, "Use 0 to 100,000 an hour."),
}).strict();

/** The one re-send of quiet OTP and transactional messages: on or off, and the hourly limit (super admin). */
export function resendSettings(actor: Actor): Promise<z.infer<typeof ResendSettings>> {
  return asPlatform(actor, async (q) => {
    const r = (await q.query<{ enabled: boolean; max_per_hour: number }>("select enabled, max_per_hour from messaging.resend_settings")).rows[0];
    return { enabled: r.enabled, maxPerHour: r.max_per_hour };
  });
}

/** Changes the re-send switch and hourly limit (super admin, audited with the old and new values). */
export function setResendSettings(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asPlatform(actor, async (q) => {
    const p = ResendSettings.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the settings.", p.error.issues[0]?.path.join("."));
    const was = (await q.query("select enabled, max_per_hour from messaging.resend_settings for update")).rows[0];
    if (!was) return fail("The re-send settings are missing. Run the database migration again.");
    await q.query("update messaging.resend_settings set enabled = $1, max_per_hour = $2, updated_by = $3, updated_at = now()",
      [p.data.enabled, p.data.maxPerHour, actor.userId]);
    await audit(q, { action: "sms.resend_settings_changed", targetType: "sms_settings", targetId: "resend", ...meta4(meta), metadata: { was, now: p.data } });
    return done(p.data.enabled ? "Saved. Quiet messages are re-sent once, within the hourly limit." : "Saved. Re-sending is off.", undefined);
  });
}

// ---------- Failure bursts and the daily failure summary (step 10c, sms/design/lessons-from-current-platform.md) ----------

/** One route's failures: a country, network, class and partner (null: no partner took them), with the most common failure. */
export type RouteFailures = {
  country: string; network: string; class: string; partnerId: string | null; partnerName: string;
  answered: number; failed: number; failedPct: number; topCode: string | null; topCodeCount: number; topMeaning: string | null;
};
type RouteFailureRow = { country: string; network: string; class: string; partner_id: string | null; partner_name: string; answered: string;
  failed: string; failed_pct: string; top_code: string | null; top_code_count: string | null; top_meaning: string | null };
const ROUTE_FAILURE_COLS = `country, network, class, partner_id, partner_name, answered::text, failed::text, failed_pct::text, top_code,
  top_code_count::text, top_meaning`;
const toRouteFailures = (r: RouteFailureRow): RouteFailures => ({
  country: r.country, network: r.network, class: r.class, partnerId: r.partner_id, partnerName: r.partner_name,
  answered: Number(r.answered), failed: Number(r.failed), failedPct: Number(r.failed_pct), topCode: r.top_code,
  topCodeCount: Number(r.top_code_count ?? 0), topMeaning: r.top_meaning });
// Partner names are cut so an alert's advice always fits in its 300 characters (finding S-120).
const routeName = (f: RouteFailures) => `${f.country} ${f.network} ${f.class} via ${f.partnerName.slice(0, 40)}`;
/** The UTC hour after which yesterday's summary is sent: 07:00 in Lagos, when late reports are in and people are up. */
const SUMMARY_HOUR_UTC = 6;
/** Most route alerts one tick raises; the rest go in one alert, so one outage can't flood the console (S-119). */
const MAX_ROUTE_ALERTS = 5;

/**
 * The scheduled failure check (a lesson from today's platform, where a failing route was found only when customers
 * complained). Every tick: a route failing over the super admin's bar in the last window raises a high alert, once
 * an hour per route (the ref carries the hour), naming the most common failure; past [MAX_ROUTE_ALERTS] the rest go
 * in one alert. Once a day after [SUMMARY_HOUR_UTC]: yesterday's routes over the bar in one medium alert, worst
 * first; nothing when none were. The two parts run in separate transactions, so a slow summary can never undo the
 * burst alerts (finding S-116). System context; these alerts reach the super admin only, so partner names are allowed.
 */
export async function checkSmsFailures(now = new Date()): Promise<{ bursts: number; summary: boolean }> {
  const bursts = await withPlatform({ userId: SYSTEM_USER_ID }, async (q) => {
    await q.query("set local statement_timeout = '15s'");
    // One tick at a time, so two overlapping ticks can't both raise the same alert (S-119).
    if (!(await q.query<{ ok: boolean }>("select pg_try_advisory_xact_lock(hashtext('messaging.failure_bursts')) ok")).rows[0].ok) return 0;
    const rows = (await q.query<RouteFailureRow & { window_minutes: number }>(
      `select ${ROUTE_FAILURE_COLS}, window_minutes from messaging.failure_bursts()`)).rows;
    const hour = now.toISOString().slice(0, 13);
    let raised = 0;
    for (const r of rows.slice(0, MAX_ROUTE_ALERTS)) {
      const f = toRouteFailures(r);
      const top = f.topMeaning ? ` Mostly: ${f.topMeaning.slice(0, 90)} (${f.topCode}).` : "";
      if (await raiseAlert(q, { kind: "sms", severity: "high", ref: `route-failures:${f.country}:${f.network}:${f.class}:${f.partnerId ?? "none"}:${hour}`,
        label: "SMS route failing",
        summary: `${routeName(f)}: ${f.failedPct}% of ${f.answered} failed in the last ${r.window_minutes} min. Check the partner or move the route.${top}` })) raised++;
    }
    if (rows.length > MAX_ROUTE_ALERTS && await raiseAlert(q, { kind: "sms", severity: "high", ref: `route-failures-many:${hour}`, label: "Many SMS routes failing",
      summary: `${rows.length} SMS routes are failing over the bar right now, more than the ${MAX_ROUTE_ALERTS} alerted one by one. That points at a network or our own side. Check route failures and the gateway.` })) raised++;
    return raised;
  });
  if (now.getUTCHours() < SUMMARY_HOUR_UTC) return { bursts, summary: false };
  const summary = await withPlatform({ userId: SYSTEM_USER_ID }, async (q) => {
    await q.query("set local statement_timeout = '60s'");
    const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const day = new Date(today.getTime() - 86_400_000).toISOString().slice(0, 10);
    // Claimed by moving summary_day forward, so two ticks can't both send it; a failure rolls the claim back and the
    // next tick tries again.
    const claim = (await q.query<{ min_answered: number; failed_pct: number }>(
      `update messaging.failure_alert_settings set summary_day = $1::date
        where enabled and (summary_day is null or summary_day < $1::date) returning min_answered, failed_pct`, [day])).rows[0];
    if (!claim) return false;
    // Whole UTC days as timestamps, never a bare date, so the session's time zone can't move the day (S-121).
    const worst = (await q.query<RouteFailureRow>(`select ${ROUTE_FAILURE_COLS} from messaging.route_failures($1::timestamptz, $2::timestamptz)`,
      [`${day}T00:00:00Z`, today.toISOString()])).rows
      .map(toRouteFailures).filter((f) => f.answered >= claim.min_answered && f.failedPct >= claim.failed_pct);
    if (!worst.length) return false;
    // As many routes as fit in an alert's 300 characters, worst first, then how many more (S-120).
    const head = `${worst.length} SMS route(s) failed over the bar on ${day} (UTC): `;
    const lines: string[] = [];
    for (const f of worst) {
      const line = `${routeName(f)} ${f.failedPct}% of ${f.answered}`;
      if (head.length + [...lines, line].join("; ").length + 40 > 300) break;
      lines.push(line);
    }
    const more = worst.length > lines.length ? `; and ${worst.length - lines.length} more` : "";
    return raiseAlert(q, { kind: "sms", severity: "medium", ref: `sms-failures-daily:${day}`, label: "SMS failures yesterday",
      summary: `${head}${lines.join("; ")}${more}. See route failures in the console.` });
  });
  return { bursts, summary };
}

/**
 * Failures per route for the super admin's console and investigations: messages sent between [from] and [to] (at
 * most 31 days), worst first. Names partners, so platform only.
 */
export function routeFailures(actor: Actor, input: unknown): Promise<Result<RouteFailures[]>> {
  return asPlatform(actor, async (q) => {
    const p = z.object({ from: z.coerce.date(), to: z.coerce.date() }).strict()
      .refine((x) => x.to > x.from && x.to.getTime() - x.from.getTime() <= 31 * 86_400_000, "Choose a period of up to 31 days.").safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Choose a period of up to 31 days.", "from");
    // A month of messages is a big read: bounded, so a console request can't hold the database (S-122).
    await q.query("set local statement_timeout = '20s'");
    const rows = (await q.query<RouteFailureRow>(`select ${ROUTE_FAILURE_COLS} from messaging.route_failures($1, $2) limit 500`, [p.data.from, p.data.to])).rows;
    return done("", rows.map(toRouteFailures));
  });
}

const FailureAlertSettings = z.object({
  enabled: z.boolean(),
  windowMinutes: z.number().int().min(5, "Use a window of 5 to 240 minutes.").max(240, "Use a window of 5 to 240 minutes."),
  // Fewer answered messages than this and the route is left alone, so a few bad numbers can't raise an alert.
  minAnswered: z.number().int().min(10, "Judge on at least 10 messages.").max(1_000_000),
  failedPct: z.number().int().min(1, "Use a bar between 1 and 100 percent.").max(100, "Use a bar between 1 and 100 percent."),
}).strict();

/** When route failures raise an alert (super admin). */
export function failureAlertSettings(actor: Actor): Promise<z.infer<typeof FailureAlertSettings>> {
  return asPlatform(actor, async (q) => {
    const r = (await q.query<{ enabled: boolean; window_minutes: number; min_answered: number; failed_pct: number }>(
      "select enabled, window_minutes, min_answered, failed_pct from messaging.failure_alert_settings")).rows[0];
    // A missing row (migration not run) reads as off with the defaults, rather than an error on the settings page.
    if (!r) return { enabled: false, windowMinutes: 30, minAnswered: 50, failedPct: 30 };
    return { enabled: r.enabled, windowMinutes: r.window_minutes, minAnswered: r.min_answered, failedPct: r.failed_pct };
  });
}

/** Changes when route failures raise an alert (super admin, audited with the old and new values). */
export function setFailureAlertSettings(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asPlatform(actor, async (q) => {
    const p = FailureAlertSettings.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the settings.", p.error.issues[0]?.path.join("."));
    const was = (await q.query("select enabled, window_minutes, min_answered, failed_pct from messaging.failure_alert_settings for update")).rows[0];
    if (!was) return fail("The failure alert settings are missing. Run the database migration again.");
    await q.query(`update messaging.failure_alert_settings set enabled = $1, window_minutes = $2, min_answered = $3, failed_pct = $4,
      updated_by = $5, updated_at = now()`, [p.data.enabled, p.data.windowMinutes, p.data.minAnswered, p.data.failedPct, actor.userId]);
    await audit(q, { action: "sms.failure_alerts_changed", targetType: "sms_settings", targetId: "failure_alerts", ...meta4(meta), metadata: { was, now: p.data } });
    return done(p.data.enabled ? "Saved. Failing routes raise an alert." : "Saved. Route failure alerts are off.", undefined);
  });
}

const DemotionSettings = z.object({
  enabled: z.boolean(),
  // Percent of answered messages (delivered ÷ delivered + failed) a partner must deliver to stay in place.
  barPct: z.number().int().min(1, "Use a bar between 1 and 99 percent.").max(99, "Use a bar between 1 and 99 percent."),
  // Fewer answered messages than this in the window and the partner is left alone (too few to judge).
  minAnswered: z.number().int().min(20, "Judge on at least 20 messages.").max(1_000_000),
  windowHours: z.number().int().min(1, "Use a window of 1 to 24 hours.").max(24, "Use a window of 1 to 24 hours."),
}).strict();

/** The quality bar for automatic demotion (super admin). */
export function demotionSettings(actor: Actor): Promise<z.infer<typeof DemotionSettings>> {
  return asPlatform(actor, async (q) => {
    const r = (await q.query<{ enabled: boolean; bar_pct: number; min_answered: number; window_hours: number }>(
      "select enabled, bar_pct, min_answered, window_hours from messaging.demotion_settings")).rows[0];
    return { enabled: r.enabled, barPct: r.bar_pct, minAnswered: r.min_answered, windowHours: r.window_hours };
  });
}

/** Changes the quality bar for automatic demotion (super admin, audited with the old and new values). */
export function setDemotionSettings(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asPlatform(actor, async (q) => {
    const p = DemotionSettings.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the settings.", p.error.issues[0]?.path.join("."));
    const d = p.data;
    const was = (await q.query("select enabled, bar_pct, min_answered, window_hours from messaging.demotion_settings for update")).rows[0];
    // The migration writes the one row; without it nothing would be saved, so say so rather than report success.
    if (!was) return fail("The demotion settings are missing. Run the database migration again.");
    await q.query(`update messaging.demotion_settings set enabled = $1, bar_pct = $2, min_answered = $3, window_hours = $4,
        updated_by = $5, updated_at = now()`, [d.enabled, d.barPct, d.minAnswered, d.windowHours, actor.userId]);
    await audit(q, { action: "sms.demotion_settings_changed", targetType: "sms_settings", targetId: "demotion", ...meta4(meta),
      metadata: { was, now: d } });
    return done(d.enabled ? "Saved. Partners below the bar are demoted at the next hourly check." : "Saved. Automatic demotion is off.", undefined);
  });
}

// ---------- Replies from phones (inbound, MO; step 8, sms/design/partner-connections.md) ----------

const ReplyNumber = z.object({
  number: z.string().regex(/^[0-9]{3,15}$/, "Use the number or short code as digits only, like 2348012345678 or 33221."),
  country: z.string().regex(/^[A-Z]{2}$/, "Use a two-letter country code, like NG."),
  // Null: shared by every business (a reply goes to a business only when it alone texted that phone from it).
  tenantId: uuid.nullable(),
  // The partners that carry the number: replies about it from any other partner are nobody's (finding S-087).
  partnerIds: z.array(uuid).min(1, "Choose the partner that carries this number.").max(20),
  // Moving a number another business holds: its replies stay unmatched for 72 hours after (S-089).
  confirmMove: z.boolean().optional(),
  note: z.string().max(200).optional(),
}).strict();

/**
 * Says which business a reply number or short code belongs to (or that it is shared) and which partners carry it
 * (super admin). Only replies to a listed number, from a partner that carries it, can be matched to a business.
 * Giving a held number to another business needs confirmMove, and replies to it are nobody's for the next 72 hours,
 * so a reply meant for the old holder never reaches the new one.
 */
export function saveReplyNumber(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asPlatform(actor, async (q) => {
    const p = ReplyNumber.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the number.", p.error.issues[0]?.path.join("."));
    const d = p.data;
    if (d.tenantId) {
      const t = await getTenant(q, d.tenantId);
      if (!t || t.status === "deleted") return fail("That business doesn't exist.", "tenantId");
      if (!t.products.sms) return fail("Turn SMS on for that business first.", "tenantId");
    }
    // Replies only where the country carries them, to the kind of number it carries (owner, 13 Dec 2026). The same
    // per-country lock as setCountryReplies, so a setting can't change between this check and the save (S-147).
    await q.query("select pg_advisory_xact_lock(hashtext('sms-country-replies:' || $1))", [d.country]);
    const kind = d.number.length <= 8 ? "shortcode" : "long_number";
    const c = (await q.query<{ replies: boolean; shortcode: boolean; long_number: boolean }>(
      "select replies, shortcode, long_number from messaging.country_replies where country = $1", [d.country])).rows[0];
    if (!c?.replies) return fail("Replies are off for that country. Turn them on under the country's reply settings first.", "country");
    if (!c[kind]) return fail(kind === "shortcode" ? "That country doesn't carry replies to short codes." : "That country doesn't carry replies to phone numbers.", "number");
    const known = (await q.query<{ n: number }>("select count(*)::int n from messaging.partners where id = any($1::uuid[])", [d.partnerIds])).rows[0].n;
    if (known !== new Set(d.partnerIds).size) return fail("One of those partners doesn't exist.", "partnerIds");
    const old = (await q.query<{ tenant_id: string | null }>("select tenant_id from messaging.reply_numbers where number = $1", [d.number])).rows[0];
    const moving = !!old && old.tenant_id !== null && old.tenant_id !== d.tenantId;
    if (moving && !d.confirmMove) return fail("Another business holds this number. Confirm the move: its replies go to nobody for 72 hours.", "confirmMove");
    await q.query(`insert into messaging.reply_numbers(number, country, tenant_id, partner_ids, note) values ($1,$2,$3,$4,$5)
      on conflict (number) do update set country = excluded.country, tenant_id = excluded.tenant_id, partner_ids = excluded.partner_ids,
        note = excluded.note, moved_at = case when $6 then now() else messaging.reply_numbers.moved_at end`,
      [d.number, d.country, d.tenantId, [...new Set(d.partnerIds)], d.note ?? null, moving]);
    await audit(q, { tenantId: d.tenantId, action: moving ? "sms.reply_number_moved" : "sms.reply_number_saved", targetType: "reply_number", targetId: d.number,
      ...meta4(meta), metadata: { country: d.country, shared: d.tenantId === null, partners: d.partnerIds.length, from: moving ? old!.tenant_id : null } });
    return done(d.tenantId ? "Number given to the business." : "Number shared by every business.", undefined);
  });
}

/** A country's reply settings, as the super admin sets them. No row means no replies. */
export type CountryReplies = { country: string; replies: boolean; shortcode: boolean; longNumber: boolean; stopHelp: boolean; note: string | null };

/**
 * Sets whether people can text back in a country, and to short codes, phone numbers or both (super admin; owner,
 * 13 Dec 2026). Networks don't carry replies to a sender name, so a country with replies needs at least one kind.
 * stopHelp: we answer STOP and HELP there automatically. A STOP that arrives is honoured whatever is set here.
 */
export function setCountryReplies(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asPlatform(actor, async (q) => {
    const p = z.object({ country: z.string().regex(/^[A-Z]{2}$/, "Use a two-letter country code, like NG."), replies: z.boolean(),
      shortcode: z.boolean(), longNumber: z.boolean(), stopHelp: z.boolean(), note: z.string().trim().max(300).optional() }).strict()
      .refine((c) => !c.replies || c.shortcode || c.longNumber, { message: "Choose short codes, phone numbers or both.", path: ["shortcode"] })
      .refine((c) => c.replies || !(c.shortcode || c.longNumber || c.stopHelp), { message: "Turn replies on first.", path: ["replies"] })
      .safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the settings.", p.error.issues[0]?.path.join("."));
    const d = p.data;
    await q.query("select pg_advisory_xact_lock(hashtext('sms-country-replies:' || $1))", [d.country]);
    // Same keys before and after, note included, so any change shows in the audit entry (S-148).
    const was = (await q.query(`select replies, shortcode, long_number "longNumber", stop_help "stopHelp", note
      from messaging.country_replies where country = $1`, [d.country])).rows[0] ?? null;
    // Numbers already given out in the country must still be carried.
    const stranded = (await q.query<{ n: number }>(`select count(*)::int n from messaging.reply_numbers where country = $1
      and not (($2 and $3 and length(number) <= 8) or ($2 and $4 and length(number) > 8))`, [d.country, d.replies, d.shortcode, d.longNumber])).rows[0].n;
    if (stranded) return fail(`${stranded} reply number${stranded === 1 ? "" : "s"} in this country would stop working. Remove or move them first.`, "replies");
    await q.query(`insert into messaging.country_replies(country, replies, shortcode, long_number, stop_help, note, updated_by) values ($1,$2,$3,$4,$5,$6,$7)
      on conflict (country) do update set replies = excluded.replies, shortcode = excluded.shortcode, long_number = excluded.long_number,
        stop_help = excluded.stop_help, note = excluded.note, updated_by = excluded.updated_by, updated_at = now()`,
      [d.country, d.replies, d.shortcode, d.longNumber, d.stopHelp, d.note ?? null, actor.userId]);
    await audit(q, { action: "sms.country_replies_set", targetType: "sms_settings", targetId: d.country, ...meta4(meta),
      metadata: { was, now: { replies: d.replies, shortcode: d.shortcode, longNumber: d.longNumber, stopHelp: d.stopHelp, note: d.note ?? null } } });
    return done("Reply settings saved.", undefined);
  });
}

/** Every country's reply settings (super admin). */
export function countryReplies(actor: Actor): Promise<CountryReplies[]> {
  return asPlatform(actor, async (q) => (await q.query<{ country: string; replies: boolean; shortcode: boolean; long_number: boolean; stop_help: boolean; note: string | null }>(
    "select country, replies, shortcode, long_number, stop_help, note from messaging.country_replies order by country")).rows
    .map((r) => ({ country: r.country, replies: r.replies, shortcode: r.shortcode, longNumber: r.long_number, stopHelp: r.stop_help, note: r.note })));
}

/**
 * Whether people can reply to a message from this sender in this country (for the composer's "Reply STOP" line):
 * "yes", or why not: "country" (no replies there), "sender" (a sender name, or a kind of number the country doesn't
 * carry) or "number" (no reply number for the business). When it isn't "yes", a marketing text needs another way to
 * opt out, such as a link.
 */
export function replyOption(actor: Actor, input: { country: string; sender: string }): Promise<"yes" | "country" | "sender" | "number"> {
  return asBusiness(actor, "sms.send", async (q) => {
    const p = z.object({ country: z.string().regex(/^[A-Z]{2}$/), sender: z.string().trim().min(1).max(16) }).strict().safeParse(input);
    // Bad input is simply a sender no reply can reach, never a server error (S-148).
    if (!p.success) return "sender";
    const d = p.data;
    return (await q.query<{ r: "yes" | "country" | "sender" | "number" }>("select messaging.my_reply_option($1, $2) r", [d.country, d.sender])).rows[0].r;
  });
}

/** One reply, as the business sees it. text is null when it is past 90 days or can't be read. */
export type ReplyView = { id: string; from: string; to: string; text: string | null; keyword: string | null; receivedAt: Date; replyTo: string | null;
  /** The name of the campaign it answers, when it answers one. */
  campaign: string | null };

/**
 * The business's newest replies, 50 at a time (before an id to page back). Anyone who may send may read them: a
 * reply is the answer to what they sent. The text is opened here with the business's key; nothing else leaves it.
 */
export function listReplies(actor: Actor, input: { before?: string } = {}): Promise<ReplyView[]> {
  return asBusiness(actor, "sms.send", async (q, tenantId) => {
    const before = input.before && /^[0-9]{1,18}$/.test(input.before) ? input.before : null;
    // Someone who may only send campaigns (a marketing member) sees replies to campaigns and the STOP/START/HELP
    // words, not answers to messages a business's own systems sent over the API or SMPP, such as codes and alerts
    // (finding S-181, marketing rule 4). SMS managers see every reply. Row-level security (migration 0091) also keeps
    // each department to replies to messages it can see, so a keyword reply to another department's campaign is hidden.
    const all = can(actor, "sms.manage", { tenantId });
    const rows = (await q.query<{ id: string; msisdn: string; to_number: string; text_enc: string | null; keyword: string | null; received_at: Date; reply_ref: string | null; campaign: string | null }>(
      `select i.id::text, i.msisdn::text, i.to_number, i.text_enc, i.keyword, i.received_at, m.ref reply_ref, c.name campaign
         from messaging.inbound_messages i left join messaging.messages m on m.id = i.reply_to
         left join messaging.campaigns c on c.id = m.campaign_id
        where i.tenant_id = $1 and ($2::bigint is null or i.id < $2::bigint)
          and ($3 or m.campaign_id is not null or (i.keyword is not null and m.id is not null)) order by i.id desc limit 50`, [tenantId, before, all])).rows;
    return rows.map((r) => {
      let text: string | null = null;
      // A text that won't open (a rotated key, a damaged row) shows as unreadable rather than failing the list.
      try { text = r.text_enc ? decryptSmsText(tenantId, `inbound:${r.id}`, r.text_enc) : null; } catch { text = null; }
      return { id: r.id, from: r.msisdn, to: r.to_number, text, keyword: r.keyword, receivedAt: r.received_at, replyTo: r.reply_ref, campaign: r.campaign };
    });
  });
}

/**
 * Scheduled job: puts everyone who replied STOP on the shared opt-out list, recorded as the business it answered (so
 * it shows where the opt-out came from), and marks those replies done. Up to 500 a tick. One business failing never
 * holds back the others (S-092); a STOP waiting over 15 minutes raises an alert for the super admin. A STOP nobody
 * could be matched to isn't recorded: there's no business to record it as (see sms/design/partner-connections.md).
 */
export async function processSmsReplies(): Promise<{ optedOut: number; failed: number }> {
  const due = await withPlatform({ userId: SYSTEM_USER_ID }, async (q) =>
    (await q.query<{ id: string; tenant_id: string; msisdn: string; received_at: Date }>(
      "select id::text, tenant_id, msisdn::text, received_at from messaging.reply_opt_outs_due()")).rows);
  const byTenant = new Map<string, { id: string; msisdn: string }[]>();
  for (const r of due) byTenant.set(r.tenant_id, [...(byTenant.get(r.tenant_id) ?? []), r]);
  let optedOut = 0, failed = 0;
  for (const [tenantId, rows] of byTenant) {
    try {
      optedOut += await withSystem(tenantId, async (q) => {
        let added = 0;
        for (const r of rows) added += await recordOptOut(q, { phone: `+${r.msisdn}`, note: "Replied STOP to an SMS" });
        await q.query("select messaging.reply_opt_outs_done($1::bigint[])", [rows.map((r) => r.id)]);
        return added;
      });
    } catch {
      failed += rows.length;
    }
  }
  const oldest = due.reduce<Date | null>((m, r) => (!m || r.received_at < m ? r.received_at : m), null);
  if (oldest && Date.now() - oldest.getTime() > 15 * 60_000 && (failed || due.length >= 500)) {
    await withPlatform({ userId: SYSTEM_USER_ID }, (q) => raiseAlert(q, { kind: "sms", severity: "high", ref: "sms-stop-backlog", again: true,
      label: "SMS opt-outs waiting", summary: `${due.length}${due.length >= 500 ? "+" : ""} STOP replies are waiting to be put on the opt-out list; the oldest arrived over 15 minutes ago.` }));
  }
  return { optedOut, failed };
}
export * from "./country-rules";
export * from "./auto-replies";
export * from "./traffic-guard";
export * from "./sender-networks";
export * from "./handsets";
export * from "./lookups";
export * from "./console";
export * from "./business";
export * from "./allowances";
export * from "./reports";
export * from "./platform";
export * from "./reach";
export * from "./words";
export * from "./contacts";
export * from "./wallet";
export * from "./resellers";
export * from "./reseller-prices";
export * from "./notices";
export * from "./features";
export * from "./support";
export * from "./voice";
export * from "./newsletters";
export * from "./bills";
export * from "./ussd";
export * from "./signins";
export { NEWSLETTER_MAX_LINKS, newsletterLinks, renderNewsletter, type NewsletterParts } from "./newsletter-render";
