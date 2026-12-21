/**
 * What the super admin's SMS gateway screens read (owner, 13 Dec 2026: "for screen, implement as discussed"). Kept
 * apart from the actions in index.ts because these only read, and they name partners, costs and routes, so every one
 * is platform only (platform.sms.manage). None of them returns a phone number or a message text: the queue figures
 * come from messaging.platform_overview(), which gives counts only, so the support gate around business messages stays
 * shut (migration 0085). Business names come from the identity module in the page, never from these tables.
 */
import "server-only";
import { partnerReportUrlFromEnv, type HttpProfile } from "./http-partners";
import type { Actor } from "@/modules/identity/permissions";
import { asPlatform } from "./access";

/** Delivery for one network over the last 24 hours, from the hourly partner roll-up. */
export type NetworkDelivery = { network: string; sent: number; delivered: number; failed: number; reportDelayS: number | null };

/** The gateway at a glance. Counts stop at 1,000,001, so a full queue can't slow the console. */
export type GatewayOverview = {
  waiting: number; held: number; oldestWaiting: Date | null; acceptedLastHour: number; runningCampaigns: number;
  partners: { active: number; paused: number; demoted: number; bindsUp: number; binds: number; down: number };
  senderRequests: number;
  networks: NetworkDelivery[];
};

/** Reads the overview figures (super admin). */
export function gatewayOverview(actor: Actor): Promise<GatewayOverview> {
  return asPlatform(actor, async (q) => {
    const o = (await q.query<{ waiting: string; held: string; oldest_waiting: Date | null; accepted_hour: string; running_campaigns: string }>(
      "select * from messaging.platform_overview()")).rows[0];
    const p = (await q.query<{ active: number; paused: number; demoted: number; binds_up: number; binds: number; down: number }>(`
      select count(*) filter (where p.status = 'active')::int active, count(*) filter (where p.status = 'paused')::int paused,
             count(*) filter (where p.status = 'demoted')::int demoted,
             coalesce(sum(s.binds_up) filter (where p.status <> 'paused'), 0)::int binds_up,
             coalesce(sum(s.binds) filter (where p.status <> 'paused'), 0)::int binds,
             count(*) filter (where p.status <> 'paused' and s.down_since is not null)::int down
      from messaging.partners p left join messaging.partner_status s on s.partner_id = p.id`)).rows[0];
    const senders = (await q.query<{ n: number }>("select count(*)::int n from messaging.sender_ids where status = 'requested'")).rows[0].n;
    const nets = (await q.query<{ network: string; sent: string; delivered: string; failed: string; delay: string | null }>(`
      select network, sum(sent)::text sent, sum(delivered)::text delivered, sum(failed)::text failed,
             -- Weighted by delivered messages, so a quiet hour doesn't count as much as a busy one.
             (sum(report_delay_s * delivered) / nullif(sum(delivered) filter (where report_delay_s is not null), 0))::numeric(10,1)::text delay
      from messaging.partner_health where hour > now() - interval '24 hours'
      group by network order by sum(sent) desc limit 20`)).rows;
    return {
      waiting: Number(o?.waiting ?? 0), held: Number(o?.held ?? 0), oldestWaiting: o?.oldest_waiting ?? null,
      acceptedLastHour: Number(o?.accepted_hour ?? 0), runningCampaigns: Number(o?.running_campaigns ?? 0),
      partners: { active: p.active, paused: p.paused, demoted: p.demoted, bindsUp: p.binds_up, binds: p.binds, down: p.down },
      senderRequests: senders,
      networks: nets.map((n) => ({ network: n.network, sent: Number(n.sent), delivered: Number(n.delivered), failed: Number(n.failed),
        reportDelayS: n.delay === null ? null : Number(n.delay) })),
    };
  });
}

/** A partner as the console lists it. Never its password: only whether one is set. */
export type PartnerView = {
  id: string; name: string; host: string; port: number; tls: boolean; privateLink: boolean; reportIdFormat: string;
  systemId: string | null; binds: number; tps: number; windowSize: number; currency: string; status: "active" | "paused" | "demoted";
  hasPassword: boolean; demotedAt: Date | null; demotedByHand: boolean;
  bindsUp: number | null; downSince: Date | null; statusAt: Date | null;
  sent24: number; delivered24: number; failed24: number;
  /** smpp, or http for a partner reached through its HTTP API (migration 0107). */
  kind: "smpp" | "http";
  /** An HTTP partner's profile (how to send to it and read its reports); null for SMPP. */
  httpProfile: HttpProfile | null;
  /** Where an HTTP partner posts its delivery reports (has a secret in it; super admin only), or null until set up. */
  reportUrl: string | null;
  /** The licence the partner holds for its traffic, its reference and when it runs out (migration 0108). */
  licenceKind: string; licenceRef: string | null; licenceExpires: string | null;
};

/** Every partner with its live binds and the last 24 hours (super admin). */
export function listPartners(actor: Actor): Promise<PartnerView[]> {
  return asPlatform(actor, async (q) => (await q.query<{
    id: string; name: string; host: string; port: number; tls: boolean; private_link: boolean; report_id_format: string; system_id: string | null;
    binds: number; tps: number; window_size: number; currency: string; status: PartnerView["status"]; has_credentials: boolean;
    demoted_at: Date | null; demoted_by_hand: boolean; binds_up: number | null; down_since: Date | null; reported_at: Date | null;
    sent: string; delivered: string; failed: string; kind: "smpp" | "http"; http_profile: HttpProfile | null;
    licence_kind: string; licence_ref: string | null; licence_expires: string | null }>(`
    select p.id::text, p.kind, p.http_profile, p.licence_kind, p.licence_ref, to_char(p.licence_expires, 'YYYY-MM-DD') licence_expires, p.name, p.host, p.port, p.tls, p.private_link, p.report_id_format, p.system_id, p.binds, p.tps, p.window_size,
           p.currency, p.status, p.has_credentials, p.demoted_at, p.demoted_by_hand, s.binds_up, s.down_since, s.reported_at,
           coalesce(h.sent, 0)::text sent, coalesce(h.delivered, 0)::text delivered, coalesce(h.failed, 0)::text failed
    from messaging.partners p
    left join messaging.partner_status s on s.partner_id = p.id
    left join lateral (select sum(sent) sent, sum(delivered) delivered, sum(failed) failed from messaging.partner_health
                       where partner_id = p.id and hour > now() - interval '24 hours') h on true
    order by case p.status when 'active' then 0 when 'demoted' then 1 else 2 end, p.name`)).rows.map((r) => ({
    id: r.id, name: r.name, host: r.host, port: r.port, tls: r.tls, privateLink: r.private_link, reportIdFormat: r.report_id_format,
    systemId: r.system_id, binds: r.binds, tps: r.tps, windowSize: r.window_size, currency: r.currency, status: r.status,
    hasPassword: r.has_credentials, demotedAt: r.demoted_at, demotedByHand: r.demoted_by_hand,
    bindsUp: r.binds_up, downSince: r.down_since, statusAt: r.reported_at,
    sent24: Number(r.sent), delivered24: Number(r.delivered), failed24: Number(r.failed),
    kind: r.kind, httpProfile: r.http_profile, reportUrl: r.kind === "http" ? partnerReportUrlFromEnv(r.id) : null,
    licenceKind: r.licence_kind, licenceRef: r.licence_ref, licenceExpires: r.licence_expires,
  })));
}

/** One route: the ordered partners with each one's markup, and which sender names may use it. */
export type RouteView = {
  id: string; tenantId: string | null; country: string; network: string; class: string;
  partners: { id: string; name: string; status: string; markupPct: number | null; markupUcr: number | null }[];
  senderMode: "any" | "listed"; senders: string[]; updatedAt: Date;
};

/** Every route, platform routes first, then each business's overrides (super admin). At most 1,000. */
export function listRoutes(actor: Actor): Promise<RouteView[]> {
  return asPlatform(actor, async (q) => (await q.query<{ id: string; tenant_id: string | null; country: string; network: string; class: string;
    partners: { id: string; name: string; status: string; pct: string | null; ucr: string | null }[]; sender_mode: "any" | "listed"; senders: string[] | null; updated_at: Date }>(`
    select r.id::text, r.tenant_id::text, r.country, r.network, r.class, r.sender_mode, r.updated_at,
           (select json_agg(json_build_object('id', p.id, 'name', p.name, 'status', p.status,
                    'pct', r.markup_pct[s.pos]::text, 'ucr', r.markup_ucr[s.pos]::text) order by s.pos)
            from unnest(r.partner_ids) with ordinality s(pid, pos) join messaging.partners p on p.id = s.pid) partners,
           (select array_agg(sender_lower order by sender_lower) from messaging.route_senders where route_id = r.id) senders
    from messaging.routes r
    order by r.tenant_id nulls first, r.country, r.network = '*', r.network, r.class = '*', r.class limit 1000`)).rows.map((r) => ({
    id: r.id, tenantId: r.tenant_id, country: r.country, network: r.network, class: r.class, senderMode: r.sender_mode, updatedAt: r.updated_at,
    senders: r.senders ?? [],
    partners: (r.partners ?? []).map((p) => ({ id: p.id, name: p.name, status: p.status,
      markupPct: p.pct === null ? null : Number(p.pct), markupUcr: p.ucr === null ? null : Number(p.ucr) })),
  })));
}

/** A sender name request or approval as the super admin reviews it. */
export type SenderView = {
  id: string; tenantId: string; sender: string; country: string; status: "requested" | "approved" | "refused";
  wantsTransactional: boolean; transactional: boolean; documents: string[]; note: string | null; createdAt: Date; decidedAt: Date | null;
};

/** Sender names: requests waiting first (oldest first, so nobody waits longest), then the rest, newest first. At most 500. */
export function listSenderIds(actor: Actor): Promise<SenderView[]> {
  return asPlatform(actor, async (q) => (await q.query<{ id: string; tenant_id: string; sender: string; country: string; status: SenderView["status"];
    wants_transactional: boolean; transactional: boolean; documents: string[]; note: string | null; created_at: Date; decided_at: Date | null }>(`
    select id::text, tenant_id::text, sender, country, status, wants_transactional, transactional, documents, note, created_at, decided_at
    from messaging.sender_ids
    order by status <> 'requested', case when status = 'requested' then created_at end, decided_at desc nulls last limit 500`)).rows.map((r) => ({
    id: r.id, tenantId: r.tenant_id, sender: r.sender, country: r.country, status: r.status, wantsTransactional: r.wants_transactional,
    transactional: r.transactional, documents: r.documents, note: r.note, createdAt: r.created_at, decidedAt: r.decided_at,
  })));
}

/** The businesses the super admin has allowed to send transactional messages (finding S-067). */
export function listTransactionalBusinesses(actor: Actor): Promise<{ tenantId: string; note: string | null; enabledAt: Date }[]> {
  return asPlatform(actor, async (q) => (await q.query<{ tenant_id: string; note: string | null; enabled_at: Date }>(
    "select tenant_id::text, note, enabled_at from messaging.transactional_businesses order by enabled_at desc")).rows
    .map((r) => ({ tenantId: r.tenant_id, note: r.note, enabledAt: r.enabled_at })));
}

/** The exchange rate in use for each currency pair: the newest day, then the newest publish (as messaging.fx). */
export function listFxRates(actor: Actor): Promise<{ day: string; base: string; quote: string; rate: string; publishedAt: Date }[]> {
  return asPlatform(actor, async (q) => (await q.query<{ day: string; base: string; quote: string; rate: string; published_at: Date }>(`
    select distinct on (base, quote) day::text, base, quote, rate::text, published_at
    from messaging.fx_rates order by base, quote, day desc, published_at desc limit 200`)).rows
    .map((r) => ({ day: r.day, base: r.base, quote: r.quote, rate: r.rate, publishedAt: r.published_at })));
}

/** The small counts on the SMS gateway tabs: partners, routes, and sender names waiting for a decision. */
export function smsTabCounts(actor: Actor): Promise<{ partners: number; routes: number; senderRequests: number; countries: number }> {
  return asPlatform(actor, async (q) => {
    const r = (await q.query<{ partners: number; routes: number; senders: number; countries: number }>(`select
      (select count(*)::int from messaging.partners) partners, (select count(*)::int from messaging.routes) routes,
      (select count(*)::int from messaging.sender_ids where status = 'requested') senders,
      (select count(*)::int from messaging.country_replies where replies) countries`)).rows[0];
    return { partners: r.partners, routes: r.routes, senderRequests: r.senders, countries: r.countries };
  });
}
