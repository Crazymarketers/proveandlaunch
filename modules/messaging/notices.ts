/**
 * SMS notices, banners and spending alerts (BetaSMS spec phase 4a, migration 0099).
 *
 * The spec wants a business told when something happens to its SMS (a sender name decided, a campaign finished or
 * paused, a top-up paid, an ID check decided, a low balance), platform-wide news shown to every business (a delivery
 * problem, an offer), and an alert when a lot of money is about to go out. This file holds:
 *
 *  - notices: the business's own list (who sees each one is row-level security on messaging.notices), read marks,
 *    and the consumer that turns other modules' events (credits.purchased, kyc.decided) into notices;
 *  - banners: the super admin writes them; a business reads only the ones for it through messaging.my_banners();
 *  - spending alerts: the platform's levels (a campaign or a day over N credits raises an alert for us) and the
 *    owner's own (balance below N credits, someone else starting a campaign over N credits), and the hourly check.
 *
 * Separate from index.ts because none of it sends a text; it only tells people things.
 */
import "server-only";
import { z } from "zod";
import type { Queryable } from "@/shared/db/client";
import type { Actor } from "@/modules/identity/permissions";
import { balance } from "@/modules/billing/ledger";
import { raiseAlert } from "@/modules/admin/alerts";
import { registerConsumer, type Consumer } from "@/shared/events/consume";
import type { DeliveredEvent } from "@/shared/events/contracts";
import { SYSTEM_USER_ID, withPlatform } from "@/shared/db/tenant";
import { audit } from "@/shared/security/audit";
import { asBusiness, asPlatform } from "./access";
import type { Meta, Result } from "./index";

const fail = (error: string, field?: string): { ok: false; error: string; field?: string } => ({ ok: false, error, ...(field ? { field } : {}) });
const meta4 = (m: Meta) => ({ ip: m.ip.slice(0, 100), userAgent: m.userAgent.slice(0, 400) });
/** µcr in one credit: SMS prices are kept in millionths of a credit. */
const UCR = 1_000_000;

// ---------- Notices ----------

/** One notice as the business screens show it. */
export type NoticeView = { id: string; kind: string; text: string; link: string | null; createdAt: Date; read: boolean };
/** Notices shown per page. */
export const NOTICES_PAGE = 30;

/**
 * The signed-in person's notices, newest first, 30 at a time (sms.send). Which ones they see is decided by row-level
 * security (the notice's audience), so a member never sees the owner's money notices.
 */
export function myNotices(actor: Actor, input: { before?: string } = {}): Promise<{ notices: NoticeView[]; next: string | null }> {
  return asBusiness(actor, "sms.send", async (q, tenantId) => {
    const before = /^\d{1,18}$/.test(input.before ?? "") ? input.before! : null;
    const rows = (await q.query<{ id: string; kind: string; text: string; link: string | null; created_at: Date; read: boolean }>(
      `select n.id::text, n.kind, n.text, n.link, n.created_at, exists (select 1 from messaging.notice_reads r where r.notice_id = n.id and r.user_id = app.current_user_id()) read
         from messaging.notices n where n.tenant_id = $2 and ($1::bigint is null or n.id < $1::bigint) order by n.id desc limit ${NOTICES_PAGE + 1}`, [before, tenantId])).rows;
    const page = rows.slice(0, NOTICES_PAGE);
    return { notices: page.map((r) => ({ id: r.id, kind: r.kind, text: r.text, link: r.link, createdAt: r.created_at, read: r.read })),
      next: rows.length > NOTICES_PAGE ? page[page.length - 1].id : null };
  });
}

/** How many of the person's notices from the last 30 days are unread, for the menu. Takes the layout's transaction. */
export async function unreadNotices(q: Queryable): Promise<number> {
  return Number((await q.query<{ n: string }>(`select count(*)::text n from messaging.notices n
    where n.created_at > now() - interval '30 days'
      and not exists (select 1 from messaging.notice_reads r where r.notice_id = n.id and r.user_id = app.current_user_id())`)).rows[0].n);
}

/** Marks every notice the person can see as read (sms.send). Not audited: it changes only their own view. */
export function markNoticesRead(actor: Actor): Promise<Result> {
  return asBusiness(actor, "sms.send", async (q, tenantId) => {
    await q.query(`insert into messaging.notice_reads(notice_id, tenant_id, user_id)
      select n.id, $1, app.current_user_id() from messaging.notices n
       where not exists (select 1 from messaging.notice_reads r where r.notice_id = n.id and r.user_id = app.current_user_id())
      on conflict do nothing`, [tenantId]);
    return { ok: true, message: "All caught up.", data: undefined };
  });
}

/**
 * Writes a notice in the caller's transaction (platform, system or, for a big campaign only, the business). A notice
 * with a dedupe key is written once; a second one with the same key is dropped.
 */
export async function addNotice(q: Queryable, n: { tenantId: string; audience: "owner" | "managers" | "everyone" | "person"; userId?: string | null;
  kind: string; text: string; link?: string | null; dedupe?: string | null }): Promise<void> {
  await q.query(`insert into messaging.notices(tenant_id, audience, user_id, kind, text, link, dedupe) values ($1,$2,$3,$4,$5,$6,$7)
    on conflict (tenant_id, dedupe) do nothing`, [n.tenantId, n.audience, n.userId ?? null, n.kind, n.text.slice(0, 300), n.link ?? null, n.dedupe ?? null]);
}

/** Consumer name (platform.event_cursors). */
export const NOTICE_CONSUMER = "messaging.notices";

/**
 * Turns other modules' events into SMS notices for the owner: a top-up that was paid (from the wallet, or Stripe) and
 * an ID check decided. Runs in the business's own transaction as the system, so the insert passes row-level security;
 * the dedupe key is the event id, so a redelivered event writes nothing.
 */
async function onEvent(q: Queryable, e: DeliveredEvent): Promise<void> {
  if (!e.tenantId) return;
  if (e.type === "credits.purchased") {
    const p = (e as DeliveredEvent<"credits.purchased">).payload;
    await addNotice(q, { tenantId: e.tenantId, audience: "owner", kind: "topup_paid", link: "/sms/wallet", dedupe: `event:${e.id}`,
      text: `${p.credits.toLocaleString("en-GB")} credits were added to your balance.` });
  } else if (e.type === "kyc.decided") {
    const p = (e as DeliveredEvent<"kyc.decided">).payload;
    await addNotice(q, { tenantId: e.tenantId, audience: "owner", kind: "kyc_decided", link: "/sms/account", dedupe: `event:${e.id}`,
      text: p.approved ? `Your ID check is approved. You’re now at level ${p.level}.` : "Your ID check wasn’t approved. Open Account to see why and what to send." });
  }
}
const consumer: Consumer = { name: NOTICE_CONSUMER, types: ["credits.purchased", "kyc.decided"], handle: onEvent };
registerConsumer(consumer);

// ---------- Banners ----------

/** A banner as a business sees it. */
export type BannerView = { id: string; tone: "info" | "issue" | "promo"; text: string; link: string | null };

/** The banners showing now for the business in the transaction (at most 3, problems first). Takes the layout's transaction. */
export async function myBanners(q: Queryable): Promise<BannerView[]> {
  return (await q.query<BannerView>("select id::text, tone, text, link from messaging.my_banners()")).rows;
}

/** A banner as the console lists it. */
export type ConsoleBanner = BannerView & { tenantIds: string[] | null; startsAt: Date; endsAt: Date; endedAt: Date | null; live: boolean };

/** The last 50 banners, newest first (platform.sms.manage). */
export function listBanners(actor: Actor): Promise<ConsoleBanner[]> {
  return asPlatform(actor, async (q) => (await q.query(`select id::text, tone, text, link, tenant_ids, starts_at, ends_at, ended_at,
      (ended_at is null and now() between starts_at and ends_at) live from messaging.banners order by created_at desc limit 50`)).rows
    .map((r) => ({ id: r.id, tone: r.tone, text: r.text, link: r.link, tenantIds: r.tenant_ids, startsAt: r.starts_at, endsAt: r.ends_at, endedAt: r.ended_at, live: r.live })));
}

const LINK = /^(\/sms(\/[A-Za-z0-9_/-]*)?(\?[A-Za-z0-9=&_-]*)?|https:\/\/[A-Za-z0-9.-]+(\/[A-Za-z0-9._~/?=&%-]*)?)$/;
const NewBanner = z.object({
  tone: z.enum(["info", "issue", "promo"]),
  text: z.string().trim().min(3, "Write the banner.").max(280, "Keep it to 280 characters."),
  link: z.string().trim().max(300).regex(LINK, "Use a page in SMS (starting /sms) or an https:// link.").optional().or(z.literal("")),
  tenantIds: z.array(z.string().uuid()).max(500, "Choose up to 500 businesses, or leave it for everyone.").optional(),
  startsAt: z.coerce.date().optional(),
  hours: z.number().int().min(1, "Show it for at least an hour.").max(90 * 24, "Show it for up to 90 days."),
}).strict();

/**
 * Puts up a banner for every business with SMS, or for chosen ones (platform.sms.manage): a delivery problem, news or
 * an offer. Audited with what it says and who it went to.
 */
export function saveBanner(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ id: string }>> {
  return asPlatform(actor, async (q) => {
    const p = NewBanner.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the banner and try again.", p.error.issues[0]?.path.join("."));
    const starts = p.data.startsAt ?? new Date();
    if (starts.getTime() < Date.now() - 5 * 60_000) return fail("Choose a start from now on.", "startsAt");
    const ids = p.data.tenantIds?.length ? [...new Set(p.data.tenantIds)] : null;
    const id = (await q.query<{ id: string }>(`insert into messaging.banners(tone, text, link, tenant_ids, starts_at, ends_at, created_by)
      values ($1,$2,$3,$4,$5,$6,$7) returning id::text`, [p.data.tone, p.data.text, p.data.link || null, ids, starts,
      new Date(starts.getTime() + p.data.hours * 3_600_000), actor.userId])).rows[0].id;
    await audit(q, { action: "sms.banner_posted", targetType: "sms_banner", targetId: id, ...meta4(meta),
      metadata: { label: `Banner posted (${p.data.tone})`, tone: p.data.tone, text: p.data.text, businesses: ids?.length ?? "all", hours: p.data.hours } });
    return { ok: true, message: "Banner posted. Businesses see it on their next page.", data: { id } };
  });
}

/** Takes a banner down now (platform.sms.manage). */
export function endBanner(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asPlatform(actor, async (q) => {
    const p = z.object({ id: z.string().uuid() }).strict().safeParse(input);
    if (!p.success) return fail("That banner wasn’t found.");
    const r = await q.query("update messaging.banners set ended_at = now() where id = $1 and ended_at is null", [p.data.id]);
    if (!r.rowCount) return fail("That banner is already down.");
    await audit(q, { action: "sms.banner_ended", targetType: "sms_banner", targetId: p.data.id, ...meta4(meta), metadata: { label: "Banner taken down" } });
    return { ok: true, message: "Banner taken down.", data: undefined };
  });
}

// ---------- Spending alerts ----------

/** The platform's alert levels, in credits (null: off). */
export type NoticeSettings = { campaignOverCredits: number | null; dayOverCredits: number | null; lowBalanceCredits: number | null };

/** The platform's alert levels (platform.sms.manage). */
export function noticeSettings(actor: Actor): Promise<NoticeSettings> {
  return asPlatform(actor, async (q) => {
    const r = (await q.query("select campaign_over_ucr, day_over_ucr, low_balance_credits from messaging.notice_settings where id = 1")).rows[0];
    return { campaignOverCredits: r.campaign_over_ucr == null ? null : Number(r.campaign_over_ucr) / UCR,
      dayOverCredits: r.day_over_ucr == null ? null : Number(r.day_over_ucr) / UCR, lowBalanceCredits: r.low_balance_credits };
  });
}

const credits = z.number().int().min(1, "Use at least 1 credit, or leave it empty to turn it off.").max(100_000_000).nullable();
const SetSettings = z.object({ campaignOverCredits: credits, dayOverCredits: credits, lowBalanceCredits: credits }).strict();

/** Sets the platform's alert levels (platform.sms.manage). Audited with the old and new levels. */
export function setNoticeSettings(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asPlatform(actor, async (q) => {
    const p = SetSettings.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the levels and try again.", p.error.issues[0]?.path.join("."));
    const was = (await q.query("select campaign_over_ucr, day_over_ucr, low_balance_credits from messaging.notice_settings where id = 1 for update")).rows[0];
    const toUcr = (c: number | null) => (c == null ? null : c * UCR);
    await q.query(`update messaging.notice_settings set campaign_over_ucr = $1, day_over_ucr = $2, low_balance_credits = $3, updated_at = now(), updated_by = $4 where id = 1`,
      [toUcr(p.data.campaignOverCredits), toUcr(p.data.dayOverCredits), p.data.lowBalanceCredits, actor.userId]);
    await audit(q, { action: "sms.alert_levels_set", targetType: "notice_settings", targetId: "1", ...meta4(meta),
      metadata: { label: "SMS alert levels changed", before: { campaignOverUcr: was.campaign_over_ucr, dayOverUcr: was.day_over_ucr, lowBalance: was.low_balance_credits },
        after: p.data } });
    return { ok: true, message: "Saved. The next check uses these levels.", data: undefined };
  });
}

/** The owner's own levels, in credits, and the platform's low-balance level used when the owner hasn't chosen one. */
export type OwnerAlerts = { lowBalanceCredits: number | null; campaignOverCredits: number | null; platformLowBalance: number | null; ownLowBalance: boolean };

/** The levels that apply to the actor's business (sms.allocate: the owner). */
export function ownerAlerts(actor: Actor): Promise<OwnerAlerts> {
  return asBusiness(actor, "sms.allocate", async (q, tenantId) => {
    const r = (await q.query("select low_balance_credits, campaign_over_ucr, platform_low_balance from messaging.my_alert_rules()")).rows[0];
    const own = (await q.query("select low_balance_credits from messaging.owner_alerts where tenant_id = $1", [tenantId])).rows[0];
    return { lowBalanceCredits: r?.low_balance_credits ?? null, campaignOverCredits: r?.campaign_over_ucr == null ? null : Number(r.campaign_over_ucr) / UCR,
      platformLowBalance: r?.platform_low_balance ?? null, ownLowBalance: own?.low_balance_credits != null };
  });
}

const SetOwnerAlerts = z.object({
  /** 0 turns the low-balance notice off; null goes back to the platform's level. */
  lowBalanceCredits: z.number().int().min(0).max(100_000_000).nullable(),
  campaignOverCredits: credits,
}).strict();

/** Saves the owner's own levels (sms.allocate: the owner). Audited in the business's log. */
export function setOwnerAlerts(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asBusiness(actor, "sms.allocate", async (q, tenantId) => {
    const p = SetOwnerAlerts.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the levels and try again.", p.error.issues[0]?.path.join("."));
    await q.query(`insert into messaging.owner_alerts(tenant_id, low_balance_credits, campaign_over_ucr, updated_by) values ($1,$2,$3,$4)
      on conflict (tenant_id) do update set low_balance_credits = excluded.low_balance_credits, campaign_over_ucr = excluded.campaign_over_ucr,
        updated_by = excluded.updated_by, updated_at = now()`,
      [tenantId, p.data.lowBalanceCredits, p.data.campaignOverCredits == null ? null : p.data.campaignOverCredits * UCR, actor.userId]);
    await audit(q, { action: "sms.owner_alerts_set", targetType: "tenant", targetId: tenantId, ...meta4(meta), metadata: { label: "SMS alerts changed", ...p.data } });
    return { ok: true, message: "Saved.", data: undefined };
  });
}

/**
 * At Send (startCampaign, in its transaction): tells the owner when someone else starts a campaign expected to cost
 * more than the owner's level. Returns whether the platform's own level was passed too, so the caller raises our
 * alert once the campaign is committed (admin alerts are written in a platform transaction).
 */
export async function noteBigCampaign(q: Queryable, actor: Actor, c: { id: string; name: string; totalUcr: number }): Promise<void> {
  const r = (await q.query<{ campaign_over_ucr: string | null }>("select campaign_over_ucr from messaging.my_alert_rules()")).rows[0];
  if (actor.role !== "owner" && r?.campaign_over_ucr != null && c.totalUcr > Number(r.campaign_over_ucr)) {
    // A plain insert: the person starting it can't read the owner's notices, and ON CONFLICT would need to. A campaign
    // starts once, and the unique dedupe key refuses a second notice anyway.
    await q.query("insert into messaging.notices(tenant_id, audience, kind, text, link, dedupe) values ($1, 'owner', 'big_campaign', $2, $3, $4)",
      [actor.tenantId, `A campaign over your alert level was started: “${c.name.slice(0, 80)}”, about ${Math.ceil(c.totalUcr / UCR).toLocaleString("en-GB")} credits.`,
        `/sms/campaigns/${c.id}`, `big_campaign:${c.id}`]);
  }
}

/** Raises our alert when a started campaign is expected to cost more than the platform's level. Its own platform transaction. */
export async function alertBigCampaign(tenantId: string, campaignId: string, totalUcr: number): Promise<void> {
  await withPlatform({ userId: SYSTEM_USER_ID }, async (q) => {
    const over = (await q.query<{ campaign_over_ucr: string | null }>("select campaign_over_ucr from messaging.notice_settings where id = 1")).rows[0]?.campaign_over_ucr;
    if (over == null || totalUcr <= Number(over)) return;
    await raiseAlert(q, { kind: "sms", severity: "medium", tenantId, ref: `sms-big-campaign:${campaignId}`, label: "Big SMS campaign",
      summary: `A campaign expected to cost about ${Math.ceil(totalUcr / UCR).toLocaleString("en-GB")} credits was started (level ${Math.round(Number(over) / UCR).toLocaleString("en-GB")}).` });
  });
}

/**
 * The hourly check (jobs route): a business charged more than the platform's daily level today raises an alert for us
 * (once a day each), an owner whose balance fell below their level gets a notice (once a day each), and notices older
 * than 90 days are deleted. Runs at most once an hour however often the job ticks.
 */
export async function checkSmsSpending(now = new Date()): Promise<{ ran: boolean; alerts: number; lowBalance: number; purged: number }> {
  return withPlatform({ userId: SYSTEM_USER_ID }, async (q) => {
    // The row lock makes two overlapping job runs take turns; the second sees checked_at and stops.
    const s = (await q.query<{ day_over_ucr: string | null; checked_at: Date | null }>(
      "select day_over_ucr, checked_at from messaging.notice_settings where id = 1 for update")).rows[0];
    if (s.checked_at && now.getTime() - s.checked_at.getTime() < 3_600_000) return { ran: false, alerts: 0, lowBalance: 0, purged: 0 };
    await q.query("update messaging.notice_settings set checked_at = $1 where id = 1", [now]);
    const day = now.toISOString().slice(0, 10);
    const rows = (await q.query<{ tenant_id: string; charged_ucr: string; low_balance_credits: number | null }>(
      "select tenant_id::text, charged_ucr::text, low_balance_credits from messaging.big_spenders($1, interval '7 days')", [`${day}T00:00:00Z`])).rows;
    let alerts = 0, lowBalance = 0;
    for (const r of rows) {
      if (s.day_over_ucr != null && Number(r.charged_ucr) > Number(s.day_over_ucr)
        && await raiseAlert(q, { kind: "sms", severity: "medium", tenantId: r.tenant_id, ref: `sms-big-day:${r.tenant_id}:${day}`, label: "Big SMS day",
          summary: `A business has been charged about ${Math.ceil(Number(r.charged_ucr) / UCR).toLocaleString("en-GB")} credits for texts today.` })) alerts++;
      if (r.low_balance_credits && r.low_balance_credits > 0) {
        const b = await balance(q, r.tenant_id);
        if (b < r.low_balance_credits) {
          await addNotice(q, { tenantId: r.tenant_id, audience: "owner", kind: "low_balance", link: "/sms/wallet", dedupe: `low_balance:${day}`,
            text: `Your balance is ${b.toLocaleString("en-GB")} credits, below your alert level of ${r.low_balance_credits.toLocaleString("en-GB")}. Top up so texts keep going out.` });
          lowBalance++;
        }
      }
    }
    const purged = (await q.query<{ n: number }>("select messaging.purge_notices() n")).rows[0].n;
    return { ran: true, alerts, lowBalance, purged };
  });
}
