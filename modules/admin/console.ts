/**
 * Read models for the platform console. Every function takes the platform transaction's `q`
 * (from withPlatform after requireActor('platform.console')), so RLS applies as platform staff.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";
import type { Product, Products } from "@/modules/identity/entitlements";
import type { RunIntake } from "@/modules/identity/run-intake";
import { getAppBrand, type AppBrand, type DomainState } from "@/modules/business/white-label";
import { effectiveRoute, overridesOf, platformDefault, type Capability, type RouteChoices } from "@/modules/integrations/routing";
import { appClientSetup, failingProviders, headerHealth, needsKey, partnerStatus, providerHealthMany, serverSecretStatus, storedServerSecretCheck, takesAppSecret, takesConsoleKey, type PartnerStatus, type ServerSecretStatus } from "@/modules/integrations/live";
import type { ProviderHealth } from "@/modules/integrations/contract";
import { monthShort, shortDate } from "@/shared/format";
import { waterfallCost, type WaterfallStep } from "./pricing-math";
import { badRange, type AuditFilter } from "./audit-filter";
import { getRunIntake, listTenants, listPeople, ownerNames, pendingProductRequests, tenantIdsByName, tenantNames, userIdsByName, userNames } from "@/modules/identity/directory";
import { balances, movements, totalsFor, usageByOpAll, usageKind } from "@/modules/billing/ledger";
import { collectedCents, paymentProblems } from "@/modules/billing/accounts";
import { standingOf } from "@/modules/billing/standing";
import { dailyUsage, defaultRoute, listProviders, routes, usageByOperation, usageByTenant } from "@/modules/integrations/registry";
import { platformSignIns, signInClient, signInRedirectUri, signInSpec, type SignInSummary } from "@/modules/integrations";

/** A business's state as the console list shows it. */
export type BizStatus = "Active" | "Low balance" | "Invited" | "Suspended" | "Deleting";
/** One business as the console lists it: plan, seats, owner, credit balance, usage, revenue and cost this period. */
export type Biz = {
  id: string; slug: string; name: string; city: string; country: string; planKey: string; plan: string; fee: number;
  users: number; seats: number; owner: string; ownerId: string | null; balance: number; used: number; cost: number;
  renews: string; status: BizStatus; suspended: boolean; deleting: boolean; deleteAfter: Date | null;
  revenue: number; kept: number; margin: number; products: Products;
  /** The route the business really uses: its own choices over the platform default. */
  route: RouteChoices;
  /** The kinds of data the business has its own choice for; the rest follow the platform default. */
  overrides: Capability[];
  initials: string;
};

/** A plan in the price book. */
export type Plan = { id: string; key: string; name: string; fee: number; seats: number; credits: number; version: number };
/** The live price book: unit price, plans, priced operations and every version. */
export type PriceBook = { version: number; unit: number; plans: Plan[]; ops: { key: string; name: string; description: string; credits: number; cost: number }[];
  versions: { version: number; note: string; starts: string; live: boolean }[] };

/** Reads the price book, newest version first. */
export async function priceBook(q: Queryable): Promise<PriceBook> {
  const v = await q.query<{ version: number; unit_price_cents: string; note: string; starts: string }>("select * from admin.price_book order by version desc");
  const live = v.rows[0];
  const plans = await q.query<{ id: string; key: string; name: string; price_cents: number; seats_included: number; credits_included: number; version: number }>(
    `select distinct on (key) id, key, name, price_cents, seats_included, credits_included, version, sort from admin.plans order by key, version desc`);
  const ops = await q.query<{ key: string; name: string; description: string; credits: string; partner_cost_cents: string }>(
    "select * from admin.operation_prices where version = (select max(version) from admin.operation_prices) order by sort");
  return {
    version: live?.version ?? 0,
    unit: live ? Number(live.unit_price_cents) / 100 : 0.1,
    plans: plans.rows.sort((a, b) => a.price_cents - b.price_cents).map((p) => ({ id: p.id, key: p.key, name: p.name, fee: p.price_cents / 100, seats: p.seats_included, credits: p.credits_included, version: p.version })),
    ops: ops.rows.map((o) => ({ key: o.key, name: o.name, description: o.description, credits: Number(o.credits), cost: Number(o.partner_cost_cents) / 100 })),
    versions: v.rows.map((r, i) => ({ version: r.version, note: r.note, starts: r.starts, live: i === 0 })),
  };
}

/** One provider price line on the console's cost page: expected and worst cost, and whether a miss is still charged. */
export type ProviderCostRow = { provider: string; item: string; label: string; unit: string; expected: number; worst: number; chargedOnMiss: boolean; source: string; checked: string };
/** The expected cost of one lookup route (a waterfall of providers), per lookup and per successful answer. */
export type WaterfallRoute = { route: string; name: string; opKey: string; successRate: number; steps: WaterfallStep[];
  perLookup: { expected: number; worst: number }; perSuccess: { expected: number; worst: number } };
/** Everything the provider costs page shows. Console only. */
export type ProviderCosts = { providers: { name: string; items: ProviderCostRow[] }[]; routes: WaterfallRoute[] };

/**
 * What each provider charges us, grouped by provider, and each waterfall's cost per lookup and per success (cents).
 * Names providers, so it is for the super admin console only (platform-only tables: a business reads nothing here).
 */
export async function providerCosts(q: Queryable): Promise<ProviderCosts> {
  const rows = (await q.query<{ provider_key: string; item: string; label: string; unit: string; expected_cents: string; worst_cents: string; charged_on_miss: boolean; source: string; checked: string }>(
    "select provider_key, item, label, unit, expected_cents, worst_cents, charged_on_miss, source, to_char(checked, 'YYYY-MM-DD') checked from admin.provider_costs order by sort, provider_key, item")).rows.map((r): ProviderCostRow => ({ provider: r.provider_key, item: r.item, label: r.label, unit: r.unit,
      expected: Number(r.expected_cents), worst: Number(r.worst_cents), chargedOnMiss: r.charged_on_miss, source: r.source, checked: r.checked }));
  const providers: ProviderCosts["providers"] = [];
  for (const r of rows) {
    const g = providers.find((p) => p.name === r.provider) ?? (providers.push({ name: r.provider, items: [] }), providers[providers.length - 1]);
    g.items.push(r);
  }
  const byKey = new Map(rows.map((r) => [`${r.provider}:${r.item}`, r]));
  const routes = (await q.query<{ route: string; name: string; op_key: string; success_rate: string }>("select * from admin.waterfall_routes order by sort")).rows;
  const steps = (await q.query<{ route: string; provider_key: string; item: string; asked: string; charged: string }>("select * from admin.waterfall_steps order by route, position")).rows;
  return {
    providers,
    routes: routes.map((r) => {
      const st: WaterfallStep[] = steps.filter((x) => x.route === r.route).map((x) => {
        const c = byKey.get(`${x.provider_key}:${x.item}`);
        return { provider: x.provider_key, item: x.item, label: c?.label ?? x.item, asked: Number(x.asked), charged: Number(x.charged), expected: c?.expected ?? 0, worst: c?.worst ?? 0 };
      });
      return { route: r.route, name: r.name, opKey: r.op_key, successRate: Number(r.success_rate), steps: st, ...waterfallCost(st, Number(r.success_rate)) };
    }),
  };
}

/** Current operation names by key (admin owns the price book). */
async function operationNames(q: Queryable): Promise<Map<string, string>> {
  return new Map((await priceBook(q)).ops.map((o) => [o.key, o.name]));
}

/** Month window: 0 = this month, 1 = last month. */
function monthRange(monthsAgo: number): [Date, Date] {
  const now = new Date();
  return [new Date(now.getFullYear(), now.getMonth() - monthsAgo, 1), new Date(now.getFullYear(), now.getMonth() - monthsAgo + 1, 1)];
}

/** Every business with this period's usage, revenue and provider cost (defaults to the current month). */
export async function businesses(q: Queryable, opts: { from?: Date; to?: Date } = {}): Promise<Biz[]> {
  const pb = await priceBook(q);
  const [from, to] = opts.from && opts.to ? [opts.from, opts.to] : monthRange(0);
  const tenants = await listTenants(q);
  const bal = await balances(q);
  const use = await usageByTenant(q, from, to);
  const rt = await routes(q);
  const platform = await defaultRoute(q);
  const rows = tenants.map((t) => ({ id: t.id, slug: t.slug, name: t.name, city: t.city, country: t.country, plan_key: t.planKey, seats: t.seats, status: t.status,
    products: t.products, renews_on: t.renewsOn, delete_after: t.deleteAfter, users: t.users, owner: t.owner?.name ?? null, owner_id: t.owner?.id ?? null,
    owner_status: t.owner?.status ?? null, balance: bal.get(t.id) ?? 0, used: use.get(t.id)?.credits ?? 0, cost_cents: use.get(t.id)?.costCents ?? 0, route: rt.get(t.id) ?? null }));
  return rows.map((x) => {
    const plan = pb.plans.find((p) => p.key === x.plan_key) ?? pb.plans[1] ?? pb.plans[0] ?? { key: x.plan_key ?? "none", name: "No plan", fee: 0, seats: x.seats, credits: 0, version: 0 };
    const deleting = x.status === "deleting";
    const suspended = x.status === "suspended" || deleting;
    const invited = x.owner_status === "invited";
    const status: BizStatus = deleting ? "Deleting" : suspended ? "Suspended" : invited ? "Invited" : x.balance < 1000 ? "Low balance" : "Active";
    const fee = x.used ? plan.fee : 0;
    const cost = Number(x.cost_cents) / 100;
    const revenue = fee + x.used * pb.unit;
    return {
      id: x.id, slug: x.slug, name: x.name, city: x.city, country: x.country, planKey: plan.key, plan: plan.name, fee: plan.fee,
      users: x.users, seats: x.seats, owner: x.owner ?? "—", ownerId: x.owner_id, balance: x.balance, used: x.used, cost,
      renews: x.renews_on ? shortDate(x.renews_on) : suspended ? "Paused" : "—",
      status, suspended, deleting, deleteAfter: x.delete_after, revenue, kept: revenue - cost, margin: revenue ? Math.round(((revenue - cost) / revenue) * 100) : 0,
      products: x.products, route: effectiveRoute(platform, x.route), overrides: overridesOf(x.route),
      initials: x.name.split(/\s+/).slice(0, 2).map((p: string) => p[0]).join("").toUpperCase(),
    };
  });
}

/** Sums revenue, cost, usage, users and balances across businesses, plus fees kept and margin. */
export function totals(list: Biz[], unit: number) {
  const t = { revenue: 0, cost: 0, used: 0, users: 0, balance: 0, fees: 0, kept: 0, margin: 0 };
  for (const b of list) { t.revenue += b.revenue; t.cost += b.cost; t.used += b.used; t.users += b.users; t.balance += Math.max(0, b.balance); }
  t.fees = t.revenue - t.used * unit;
  t.kept = t.revenue - t.cost;
  t.margin = t.revenue ? Math.round((t.kept / t.revenue) * 100) : 0;
  return t;
}

/**
 * The revenue view's billing side for a period: usage by kind across every business (what the credit ledger charged),
 * money Stripe actually collected, and the businesses whose payment failed, in grace or read-only.
 */
export async function billingSide(q: Queryable, from: Date, to: Date, unit: number) {
  const usage = (await usageByOpAll(q, from, to)).map((u) => ({ op: u.op, label: usageKind(u.op).label, units: u.units, unitName: usageKind(u.op).units, credits: u.credits, value: u.credits * unit }));
  const collected = await collectedCents(q, from, to);
  const raw = await paymentProblems(q);
  const names = await tenantNames(q, raw.map((p) => p.tenantId));
  const problems = raw.map((p) => {
    const st = standingOf({ paymentFailedAt: p.failedAt, failedAmountCents: p.amountCents, subscriptionStatus: p.subscriptionStatus });
    return { tenantId: p.tenantId, name: names.get(p.tenantId) ?? "Unknown business", state: st.state, failedAt: p.failedAt, graceEndsAt: st.graceEndsAt, amount: (p.amountCents ?? 0) / 100 };
  });
  return { usage, collected: { invoices: collected.invoices / 100, packs: collected.packs / 100 }, problems };
}

/** Revenue and partner cost for the last six months, from provider calls. */
export async function monthlyRevenue(q: Queryable) {
  const pb = await priceBook(q);
  const out: { label: string; revenue: number; cost: number }[] = [];
  for (let m = 5; m >= 0; m--) {
    const [from, to] = monthRange(m);
    const list = await businesses(q, { from, to });
    const t = totals(list, pb.unit);
    out.push({ label: monthShort(from), revenue: t.revenue, cost: t.cost });
  }
  return out;
}
export { monthRange };

/**
 * One data/provider partner as the console shows it: health, masked key, spend cap and this month's cost. Provider
 * names appear only in the console.
 */
export type Partner = {
  key: string; name: string; pillar: string; seenAs: string; keyType: string; usedFor: string; backup: string; paused: boolean; appSecret: boolean;
  status: PartnerStatus; mask: string; rotates: string; capCents: number | null; cost: number; costShare: number;
  businesses: { id: string; name: string; used: number; role: "First choice" | "Backup" }[]; health: ProviderHealth; live: boolean; liveAdapter: boolean; revoked: boolean; rotatedRecently: boolean;
  /** The last check of the key in use with the provider; null when there is no key or it was never checked. */
  keyCheck: { ok: boolean; note: string; at: Date } | null;
  /** Stripe and the assistant's model: the key is a Worker secret (set or not, masked), never a vault key. Null for others. */
  serverSecret: ServerSecretStatus | null;
  /** Partners the platform can connect by signing in (Resend, Telnyx, Apollo once approved). Null = key only. */
  signIn: PartnerSignIn | null;
  /** Google, Microsoft, RingCentral: the Worker secret holding the app's client ID, whether it's set, and the callbacks to register. */
  appClient: { env: string; set: boolean; callbacks: string[] } | null;
};
/** "Sign in with <partner>" on the console: whether our app is set up, where to set it up, and the sign-in's state. */
export type PartnerSignIn = {
  /** Our OAuth app's client id and secret are both set (Worker secrets), so the button works. */
  ready: boolean; clientIdEnv: string; clientSecretEnv: string; callback: string; setup: string;
  /** The current sign-in, without tokens; null when nobody has signed in yet. */
  state: SignInSummary | null;
};

const USES: Record<string, (r: RouteChoices) => "First choice" | "Backup" | null> = {
  TheirStack: (r) => (r.sig.startsWith("TheirStack") ? "First choice" : null),
  Apollo: (r) => (r.con.startsWith("Apollo") ? "First choice" : r.con.includes("→ Apollo") ? "Backup" : null),
  Lusha: (r) => (r.con.startsWith("Lusha") ? "First choice" : r.con.includes("→ Lusha") ? "Backup" : null),
  treg: (r) => (r.ver === "treg" ? "First choice" : r.con.includes("→ treg") ? "Backup" : null),
  Telnyx: (r) => (r.voice === "Telnyx" ? "First choice" : null),
  RingCentral: (r) => (r.voice === "Customer RingCentral" ? "First choice" : null),
  OpenAI: (r) => (r.ai === "OpenAI" ? "First choice" : null),
  Claude: (r) => (r.ai === "Claude" ? "First choice" : null),
};

/** Every provider partner with this month's cost and share of total cost. */
export async function partners(q: Queryable, list?: Biz[]): Promise<Partner[]> {
  const bizs = list ?? (await businesses(q));
  const [from, to] = monthRange(0);
  const provs = await listProviders(q, from, to);
  const r = { rows: provs.map((p) => ({ key: p.key, display_name: p.name, pillar: p.pillar, business_label: p.seenAs, key_type: p.keyType, used_for: p.usedFor, backup: p.backup,
    paused: p.paused, status: p.connection, spend_cap_cents: p.spendCapCents, cost_cents: p.costCents, prefix: p.key_?.prefix ?? "", last4: p.key_?.last4 ?? null,
    rotate_by: p.key_?.rotateBy ?? null, key_created: p.key_?.createdAt ?? null, revoked_at: p.key_?.revokedAt ?? null,
    checked_at: p.key_?.checkedAt ?? null, check_ok: p.key_?.checkOk ?? null, check_note: p.key_?.checkNote ?? null })) };
  const totalCost = r.rows.reduce((a, x) => a + Number(x.cost_cents), 0) || 1;
  const names = new Map(bizs.map((b) => [b.id, b.name]));
  // Every partner's health in three queries (not three per partner).
  const healths = await providerHealthMany(q, r.rows.map((x) => x.key));
  const signIns = await platformSignIns(q);
  const serverChecks = new Map<string, Awaited<ReturnType<typeof storedServerSecretCheck>>>();
  for (const x of r.rows) if (serverSecretStatus(x.key)) serverChecks.set(x.key, await storedServerSecretCheck(q, x.key));
  return r.rows.map((x) => {
    const h = healths.get(x.key)!;
    const health: ProviderHealth = { ...h, recentErrors: h.recentErrors.map(({ tenantId, ...e }) => ({ ...e, business: tenantId ? (names.get(tenantId) ?? "A closed business") : e.business })) };
    const revoked = !!x.revoked_at && new Date(x.revoked_at).getTime() <= Date.now();
    const uses = USES[x.key];
    const using = bizs.filter((b) => !b.suspended && (uses ? uses(b.route) : x.pillar === "Payments" || (x.pillar === "Marketing" && b.products.prove)));
    const takesKey = takesConsoleKey(x.key);
    // A server secret's key is the Worker secret: set or not, and only the check made for the key set now counts.
    const srv = serverSecretStatus(x.key);
    const srvCheck = srv ? (serverChecks.get(x.key) ?? null) : null;
    // A partner signed in with OAuth runs on that sign-in (it wins over a pasted key); its last renewal is its red/green.
    const spec = signInSpec(x.key);
    const signedIn = spec ? (signIns.get(x.key) ?? null) : null;
    const viaSignIn = !!signedIn && signedIn.status !== "signed_out";
    const pastedKey = !!x.last4 && !revoked;
    const hasKey = srv ? srv.set : pastedKey || viaSignIn;
    const checkOk = srv ? (srvCheck?.ok ?? null) : viaSignIn ? (signedIn!.status === "needs_reconnect" ? false : (signedIn!.check?.ok ?? null)) : hasKey ? x.check_ok : null;
    const status = partnerStatus({ paused: x.paused, connection: x.status, needsKey: needsKey(x.key), hasKey, checkOk, live: h.live,
      calls24h: Number(String(h.calls).replace(/[^0-9]/g, "")) || 0, errors24h: health.errors24h, latencyMs: health.latencyMs });
    return {
      key: x.key, name: x.display_name, pillar: x.pillar, seenAs: x.business_label, keyType: x.key_type, usedFor: x.used_for, backup: x.backup, paused: x.paused,
      status, mask: srv ? (srv.set ? `${srv.prefix}••••${srv.last4}` : "Not set") : x.last4 ? `${x.prefix}••••${x.last4}` : x.key_type === "Customer sign-in" ? "Held by each business" : "Runs on our servers",
      rotates: x.rotate_by ? shortDate(x.rotate_by) : "—",
      capCents: x.spend_cap_cents ? Number(x.spend_cap_cents) : null, cost: Number(x.cost_cents) / 100, costShare: Number(x.cost_cents) / totalCost,
      businesses: using.map((b) => ({ id: b.id, name: b.name, used: b.used, role: uses?.(b.route) ?? "First choice" })),
      keyCheck: srv ? srvCheck : viaSignIn ? signedIn!.check : pastedKey && x.checked_at && x.check_ok !== null ? { ok: x.check_ok, note: x.check_note ?? "", at: x.checked_at } : null,
      serverSecret: srv,
      signIn: spec ? { ready: !!signInClient(spec), clientIdEnv: spec.clientIdEnv, clientSecretEnv: spec.clientSecretEnv, callback: signInRedirectUri(x.key), setup: spec.setup,
        state: signedIn && signedIn.status !== "signed_out" ? signedIn : null } : null,
      appClient: appClientSetup(x.key),
      health, live: h.live, liveAdapter: takesKey, appSecret: takesAppSecret(x.key), revoked: srv ? false : revoked, rotatedRecently: !!x.key_created && Date.now() - new Date(x.key_created).getTime() < 3_600_000,
    };
  });
}

/** The platform default route: what every business uses unless it has its own choice (migration 0076). */
export async function platformRoute(q: Queryable): Promise<RouteChoices> {
  return platformDefault(await defaultRoute(q));
}
/** Platform routing switches (failover, weekly rebalance). */
export async function routingRules(q: Queryable): Promise<{ failover?: boolean; weekly?: boolean }> {
  return (await q.query("select value from admin.platform_settings where key = 'routing_rules'")).rows[0]?.value ?? {};
}
/** How many rows the audit log holds. */
export async function auditCount(q: Queryable): Promise<number> {
  return (await q.query<{ n: number }>("select count(*)::int n from platform.audit_log")).rows[0].n;
}
/** Job queues with their health and whether they're paused. */
export async function jobQueues(q: Queryable) {
  return (await q.query<{ key: string; name: string; metric: string; detail: string; health: string; paused: boolean }>(
    "select key, name, metric, detail, health, paused from platform.queues order by sort")).rows;
}
/** Failed jobs not yet resolved, newest first. */
export async function openFailedJobs(q: Queryable, limit = 100) {
  return (await q.query<{ id: string; tenant_id: string | null; provider_key: string; error: string; attempts: number; status: string }>(
    "select id, tenant_id, provider_key, error, attempts, status from platform.failed_jobs where status <> 'done' order by created_at desc limit $1", [limit])).rows;
}
export { providerNames } from "@/modules/integrations/registry";
export { failingProviders, headerHealth };

/** How many security alerts are open or being investigated. */
export async function openAlertCount(q: Queryable) {
  return (await q.query<{ n: number }>("select count(*)::int n from admin.security_alerts where status in ('open','investigating')")).rows[0].n;
}
/** The most recent incident with its updates, or null. */
export async function currentIncident(q: Queryable) {
  return incidentRow(q, (await q.query("select * from admin.incidents order by started_at desc limit 1")).rows[0]);
}
/** One incident by id; null for an unknown or malformed id. */
export async function incidentById(q: Queryable, id: string) {
  if (!UUID.test(id)) return null;
  return incidentRow(q, (await q.query("select * from admin.incidents where id = $1", [id])).rows[0]);
}
async function incidentRow(q: Queryable, inc: Record<string, unknown> | undefined) {
  if (!inc) return null;
  const ups = await q.query("select body, at from admin.incident_updates where incident_id = $1 order by at", [inc.id]);
  return { id: inc.id as string, title: inc.title as string, status: inc.status as string, notify: inc.notify as boolean, summary: inc.summary as string,
    affected: inc.affected as { tenantId: string; waiting: number }[], startedAt: inc.started_at as Date, updates: ups.rows as { body: string; at: Date }[] };
}

/** A security alert as the console shows it, with its timeline. */
export type Alert = { id: string; tenantId: string | null; kind: string; label: string; severity: "High" | "Medium" | "Low" | "Critical"; summary: string;
  status: "Open" | "Investigating" | "Closed"; who: string; ip: string; location: string; at: Date; timeline: [string, string][]; userId: string | null; signedOut: boolean };
const SEV: Record<string, Alert["severity"]> = { high: "High", medium: "Medium", low: "Low", critical: "Critical" };
const KIND_LABEL: Record<string, string> = { mass_export: "Mass export", unusual_login: "Unusual login", failed_permission_check: "Failed permission checks", brute_force: "Failed logins", key_leak: "Key leak", privacy_deadline: "Privacy deadline", email_delivery: "Email delivery" };
/** Every security alert, newest first. */
export async function alerts(q: Queryable): Promise<Alert[]> {
  const r = await q.query("select * from admin.security_alerts order by created_at desc");
  return r.rows.map((a) => ({
    id: a.id, tenantId: a.tenant_id, kind: a.kind, label: a.detail?.label ?? KIND_LABEL[a.kind] ?? a.kind, severity: SEV[a.severity] ?? "Low", summary: a.summary,
    status: a.status === "open" ? "Open" : a.status === "investigating" ? "Investigating" : "Closed",
    who: a.detail?.who ?? (a.detail?.role ? `Someone · ${a.detail.role}` : "Unknown"), ip: a.detail?.ip ?? "—", location: a.detail?.location ?? "—",
    at: a.created_at, timeline: a.detail?.timeline ?? [], userId: a.detail?.userId ?? null, signedOut: !!a.detail?.signedOut,
  }));
}

/** An audit log row prepared for the console: who, kind of actor, business, field changes and IP. */
export type AuditRow = { id: string; at: Date; who: string; kind: "Staff" | "Business" | "System"; action: string; business: string; tenantId: string | null;
  reason: string; field: string; before: string; after: string; ip: string };

const ACTION_LABEL: Record<string, string> = {
  "routing.changed": "Routing changed", "campaign.approved": "Campaign approved", "routing.failover_started": "Failover started",
  "credits.promo_added": "Promotional credits added", "support_access.requested": "Support access requested", "billing.payment_failed": "Payment failed", "billing.subscription_changed": "Subscription changed", "billing.portal_opened": "Billing portal opened", "billing.payment_recovered": "Overdue payment collected",
  "business.suspended": "Business suspended", "business.reactivated": "Business reactivated", "pricing.published": "Pricing version published", "pricing.losses_accepted": "Prices published below cost",
  "business.created": "Business created", "business.deletion_started": "Business deletion started", "business.restored": "Business restored",
  "plan.changed": "Plan changed", "seats.changed": "Seat limit changed", "credits.added": "Credits added", "credits.corrected": "Credits corrected",
  "credits.refunded": "Credits refunded", "owner.changed": "Owner changed", "product.turned_on": "Product turned on", "product.turned_off": "Product turned off",
  "price.changed": "Price changed", "provider.paused": "Provider paused", "provider.resumed": "Provider resumed", "key.rotated": "Key rotated",
  "key.revoked": "Key revoked", "key.restored": "Key restored", "cap.set": "Spending cap set", "delivery.resent": "Delivery sent again",
  "deliveries.resent": "Deliveries sent again", "job.retried": "Job retried", "jobs.retried": "Jobs retried", "queue.paused": "Queue paused", "queue.resumed": "Queue resumed",
  "routing.default_applied": "Default routing applied", "routing.default_changed": "Platform default routing changed", "routing.rule_changed": "Routing rule changed", "support_access.cancelled": "Access request cancelled",
  "support_access.approved": "Access approved by owner", "support_access.refused": "Access refused by owner", "support_access.opened": "Support session opened", "support_access.ended": "Support session ended",
  "security.alert_taken": "Security alert taken", "security.alert_closed": "Security alert closed", "security.alert_reopened": "Security alert reopened",
  "security.signed_out": "Person signed out", "incident.update": "Incident update", "incident.status": "Incident status changed", "incident.notify": "Incident notices changed",
  "audit.exported": "Audit log exported", "security.permission_denied": "Permission refused", "auth.signed_in": "Signed in", "auth.signed_out": "Signed out",
  "auth.mfa_enabled": "Sign-in codes set up", "action.undone": "Undone",
};
/** A readable label for an audit action key. */
export const actionLabel = (a: string) => ACTION_LABEL[a] ?? a.replace(/[._]/g, " ").replace(/^\w/, (c) => c.toUpperCase());

/** Audit rows, newest first, optionally for one business or one row. */
export async function auditRows(q: Queryable, limit = 500, opts: { tenantId?: string; id?: string } = {}): Promise<AuditRow[]> {
  const r = await q.query(`
    select a.id, a.at, a.actor_role, a.actor_user_id, a.action, a.reason, a.ip, a.metadata, a.tenant_id from platform.audit_log a
    where ($2::uuid is null or a.tenant_id = $2) and ($3::bigint is null or a.id = $3)
    order by a.at desc, a.id desc limit $1`, [limit, opts.tenantId ?? null, opts.id ?? null]);
  return toAuditRows(q, r.rows);
}

/** Turns raw audit_log rows into console rows: names for people and businesses, readable actions and changes. */
async function toAuditRows(q: Queryable, raw: Record<string, any>[]): Promise<AuditRow[]> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const users = await userNames(q, raw.map((a) => a.actor_user_id));
  const orgs = await tenantNames(q, raw.map((a) => a.tenant_id));
  return raw.map((a) => ({
    id: String(a.id), at: a.at, who: users.get(a.actor_user_id) ?? (a.actor_role === "system" ? "System" : a.metadata?.actorName ?? "Unknown"),
    kind: a.actor_role === "super_admin" ? "Staff" : a.actor_role === "system" || !a.actor_role ? "System" : "Business",
    action: a.metadata?.label ?? actionLabel(a.action), business: orgs.get(a.tenant_id) ?? "All businesses", tenantId: a.tenant_id, reason: a.reason ?? "—",
    field: a.metadata?.field ?? "—", before: a.metadata?.before ?? "—", after: a.metadata?.after ?? "—", ip: a.ip ?? "—",
  }));
}

/** How many audit entries one page of the console shows. */
export const AUDIT_PAGE_SIZE = 10;
/** One page of the audit log: its rows, how many entries match the filters, and which page of how many this is. */
export type AuditPage = { rows: AuditRow[]; total: number; page: number; pages: number };

const DAY_MS = 86_400_000;
/**
 * Midnight of a calendar day in the viewer's time zone, as a UTC instant. `tz` is the browser's getTimezoneOffset()
 * (minutes behind UTC); without it the server's own zone is used.
 */
function viewerMidnight(y: number, m: number, d: number, tz: number): Date {
  return new Date(Date.UTC(y, m, d) + tz * 60_000);
}
/** Today's date in the viewer's time zone. */
function viewerToday(now: Date, tz: number): [number, number, number] {
  const local = new Date(now.getTime() - tz * 60_000);
  return [local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()];
}

/**
 * Builds the SQL filter for the audit log from the console's filters. Every value is a bound parameter. Free text
 * matches the reason, network address, action (its key and its readable label), the person's name and the business's
 * name; LIKE wildcards in it are matched as plain characters. A custom range whose first day is after its last matches
 * nothing.
 */
async function auditWhere(q: Queryable, f: AuditFilter, now: Date): Promise<{ sql: string; args: unknown[] } | null> {
  if (badRange(f)) return null;
  const tz = Number.isFinite(f.tz) ? Math.max(-840, Math.min(840, Math.trunc(f.tz!))) : now.getTimezoneOffset();
  const args: unknown[] = [];
  const where: string[] = [];
  const arg = (v: unknown) => { args.push(v); return `$${args.length}`; };
  if (f.kind === "Staff") where.push("a.actor_role = 'super_admin'");
  else if (f.kind === "System") where.push("(a.actor_role is null or a.actor_role = 'system')");
  else if (f.kind === "Business") where.push("a.actor_role not in ('super_admin','system')");
  if (f.tenantId) where.push(`a.tenant_id = ${arg(f.tenantId)}::uuid`);
  const [y, m, d] = viewerToday(now, tz);
  if (f.period === "Today") where.push(`a.at >= ${arg(viewerMidnight(y, m, d, tz))}`);
  if (f.period === "Last 7 days") where.push(`a.at >= ${arg(viewerMidnight(y, m, d - 6, tz))}`);
  if (f.period === "Custom") {
    const day = (s?: string) => { const x = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s ?? ""); return x ? viewerMidnight(+x[1], +x[2] - 1, +x[3], tz) : null; };
    const a = day(f.from), b = day(f.to);
    if (a) where.push(`a.at >= ${arg(a)}`);
    if (b) where.push(`a.at < ${arg(new Date(b.getTime() + DAY_MS))}`);
  }
  const text = f.q?.trim().toLowerCase();
  if (text) {
    const like = arg(`%${text.replace(/[\\%_]/g, (c) => "\\" + c)}%`);
    const actions = Object.entries(ACTION_LABEL).filter(([, l]) => l.toLowerCase().includes(text)).map(([k]) => k);
    const people = await userIdsByName(q, text);
    const orgs = await tenantIdsByName(q, text);
    where.push(`(lower(coalesce(a.reason,'')) like ${like} escape '\\' or lower(coalesce(a.ip,'')) like ${like} escape '\\'
      or lower(a.action) like ${like} escape '\\' or lower(coalesce(a.metadata->>'label','')) like ${like} escape '\\'
      or lower(coalesce(a.metadata->>'actorName','')) like ${like} escape '\\'
      or a.action = any(${arg(actions)}::text[]) or a.actor_user_id = any(${arg(people)}::uuid[]) or a.tenant_id = any(${arg(orgs)}::uuid[]))`);
  }
  return { sql: where.length ? `where ${where.join(" and ")}` : "", args };
}

/** Audit rows matching the console's filters, newest first: `limit` rows starting at `offset`, plus the total that match. */
export async function auditQuery(q: Queryable, f: AuditFilter, opts: { limit: number; offset?: number; now?: Date }): Promise<{ rows: AuditRow[]; total: number }> {
  const w = await auditWhere(q, f, opts.now ?? new Date());
  if (!w) return { rows: [], total: 0 };
  const total = (await q.query<{ n: number }>(`select count(*)::int n from platform.audit_log a ${w.sql}`, w.args)).rows[0].n;
  if (!total || opts.limit <= 0) return { rows: [], total };
  const r = await q.query(`select a.id, a.at, a.actor_role, a.actor_user_id, a.action, a.reason, a.ip, a.metadata, a.tenant_id from platform.audit_log a ${w.sql}
    order by a.at desc, a.id desc limit $${w.args.length + 1} offset $${w.args.length + 2}`, [...w.args, opts.limit, Math.max(0, opts.offset ?? 0)]);
  return { rows: await toAuditRows(q, r.rows), total };
}

/**
 * One page of the audit log for the console ({@link AUDIT_PAGE_SIZE} entries), filtered and counted in the database.
 * A page number out of range is moved to the nearest page that exists (read again only in that case).
 */
export async function auditPage(q: Queryable, p: { filter: AuditFilter; page: number; now?: Date }): Promise<AuditPage> {
  const now = p.now ?? new Date();
  const asked = Math.max(1, Math.trunc(Number.isFinite(p.page) ? p.page : 1));
  let r = await auditQuery(q, p.filter, { limit: AUDIT_PAGE_SIZE, offset: (asked - 1) * AUDIT_PAGE_SIZE, now });
  const pages = Math.max(1, Math.ceil(r.total / AUDIT_PAGE_SIZE));
  const page = Math.min(pages, asked);
  if (page !== asked) r = await auditQuery(q, p.filter, { limit: AUDIT_PAGE_SIZE, offset: (page - 1) * AUDIT_PAGE_SIZE, now });
  return { rows: r.rows, total: r.total, page, pages };
}

/** One audit entry with the entries either side of it and up to six others for the same business. Null for an unknown or malformed id. */
export async function auditEntry(q: Queryable, id: string): Promise<{ row: AuditRow; newerId: string | null; olderId: string | null; related: AuditRow[] } | null> {
  if (!/^\d{1,18}$/.test(id)) return null;
  const cur = (await q.query<{ id: string; at: Date; tenant_id: string | null }>("select id::text, at, tenant_id from platform.audit_log where id = $1", [id])).rows[0];
  if (!cur) return null;
  const newer = (await q.query<{ id: string }>("select id::text from platform.audit_log where (at, id) > ($1, $2::bigint) order by at, id limit 1", [cur.at, id])).rows[0];
  const older = (await q.query<{ id: string }>("select id::text from platform.audit_log where (at, id) < ($1, $2::bigint) order by at desc, id desc limit 1", [cur.at, id])).rows[0];
  const one = await auditRows(q, 1, { id });
  const related = cur.tenant_id ? (await auditRows(q, 7, { tenantId: cur.tenant_id })).filter((r) => r.id !== id).slice(0, 6) : [];
  return { row: one[0], newerId: newer?.id ?? null, olderId: older?.id ?? null, related };
}

/** Partner cost by provider for a period (console only: provider names). */
export async function costByProvider(q: Queryable, from: Date, to: Date) {
  return (await listProviders(q, from, to)).map((p) => ({ name: p.name, pillar: p.pillar, cost: p.costCents / 100 })).filter((x) => x.cost > 0).sort((a, b) => b.cost - a.cost);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROLE_NAME: Record<string, string> = { owner: "Owner", marketing_lead: "Marketing lead", marketing_member: "Marketing member", sales: "Sales" };
/** A business's team member as the console shows them. */
export type Person = { id: string; name: string; role: string; lastSeen: Date | null; mfa: boolean; status: "Active" | "Invited" | "Signed out" | "Disabled" };
/** Everything the console's business detail page shows. */
export type BizDetail = { biz: Biz; people: Person[]; usage: { label: string; credits: number }[]; failedJobs: number; openAlerts: number; activity: AuditRow[];
  productRequests: { id: string; product: Product; requestedAt: Date }[]; runIntake: RunIntake | null; brand: AppBrand & DomainState };

/** One business for the console detail page. Returns null for an unknown or malformed id. */
export async function businessDetail(q: Queryable, id: string, opts: { from?: Date; to?: Date } = {}): Promise<BizDetail | null> {
  if (!UUID.test(id)) return null;
  const biz = (await businesses(q, opts)).find((b) => b.id === id);
  if (!biz) return null;
  const [from, to] = opts.from && opts.to ? [opts.from, opts.to] : monthRange(0);
  const ppl = await listPeople(q, id);
  const opName = await operationNames(q);
  const use = await usageByOperation(q, id, from, to);
  const jobs = await q.query("select count(*)::int n from platform.failed_jobs where tenant_id = $1 and status = 'failed'", [id]);
  const al = await q.query("select count(*)::int n from admin.security_alerts where tenant_id = $1 and status = 'open'", [id]);
  return {
    biz,
    people: ppl.map((u) => ({ id: u.id, name: u.name, role: ROLE_NAME[u.role] ?? u.role, lastSeen: u.lastLoginAt, mfa: u.mfa,
      status: u.status === "invited" ? "Invited" : u.status === "disabled" ? "Disabled" : biz.suspended ? "Signed out" : "Active" })),
    usage: use.map((u) => ({ label: opName.get(u.operation) ?? u.operation, credits: u.credits })),
    failedJobs: jobs.rows[0].n, openAlerts: al.rows[0].n,
    activity: await auditRows(q, 100, { tenantId: id }),
    // Products: what the business has asked for, its Run industry and result, and its branded app.
    productRequests: (await pendingProductRequests(q, id)).map((r) => ({ id: r.id, product: r.product, requestedAt: r.requestedAt })),
    runIntake: await getRunIntake(q, id),
    brand: await getAppBrand(q, id),
  };
}

const LEDGER_LABEL: Record<string, string> = { purchase: "Pack bought", promotion: "Promotional credits", correction: "Correction", refund: "Refund", adjustment: "Adjustment", opening: "Opening credits" };

/** Credit movements made by people (not usage), newest first. */
export async function creditMovements(q: Queryable, limit = 6) {
  const rows = await movements(q, limit);
  const names = await tenantNames(q, rows.map((x) => x.tenantId));
  return rows.map((x) => ({ id: x.id, business: names.get(x.tenantId) ?? "A removed business", what: LEDGER_LABEL[x.kind] ?? x.kind,
    reason: x.reason.split(" · ").slice(1).join(" · ") || x.reason, credits: x.delta, at: x.at }));
}

/** Month check for every wallet together: opening + added − used should equal closing. */
export async function creditCheck(q: Queryable, monthsAgo = 0) {
  const [from, to] = monthRange(monthsAgo);
  return totalsFor(q, from, to);
}

/** Webhook deliveries that failed recently (and ones resent today), newest first. */
export async function deliveries(q: Queryable, limit = 20) {
  const r = await q.query(`select d.id, d.event, d.target, d.error, d.attempts, d.status, d.created_at, d.tenant_id from platform.webhook_deliveries d
    order by d.created_at desc limit $1`, [limit]);
  const names = await tenantNames(q, r.rows.map((x) => x.tenant_id));
  return r.rows.map((x) => ({ id: x.id as string, event: x.event as string, target: x.target as string, error: x.error as string, attempts: Number(x.attempts),
    delivered: x.status === "delivered", business: x.tenant_id ? names.get(x.tenant_id) ?? "A removed business" : "All businesses", at: x.created_at as Date }));
}

const ACCESS_STATUS: Record<string, string> = { waiting: "Waiting for consent", approved: "Approved", open: "Open", ended: "Ended", cancelled: "Cancelled", refused: "Refused by owner" };
/** A support access request (staff asking an owner for time-limited access). */
export type AccessRequest = { id: string; tenantId: string; business: string; owner: string; reason: string; by: string; status: string; at: Date };

/** Every support access request, newest first. An open session past its 60 minutes counts as ended. */
export async function accessRequests(q: Queryable): Promise<AccessRequest[]> {
  const r = await q.query(`select a.id, a.tenant_id, a.reason, a.status, a.expires_at, a.created_at, a.requested_by from admin.support_access a order by a.created_at desc`);
  const orgs = await tenantNames(q, r.rows.map((x) => x.tenant_id));
  const owners = await ownerNames(q, r.rows.map((x) => x.tenant_id));
  const by = await userNames(q, r.rows.map((x) => x.requested_by));
  return r.rows.map((x) => {
    const expired = x.status === "open" && x.expires_at && new Date(x.expires_at).getTime() <= Date.now();
    return { id: x.id, tenantId: x.tenant_id, business: orgs.get(x.tenant_id) ?? "A removed business", owner: owners.get(x.tenant_id) ?? "the owner", reason: x.reason, by: by.get(x.requested_by) ?? "Platform staff", status: expired ? "Ended" : ACCESS_STATUS[x.status] ?? x.status, at: x.created_at };
  });
}

/**
 * The one open, unexpired support session and the read-only view it allows: that business's jobs and usage.
 * Lead names are hidden; Phase 3 adds leads and data quality here.
 */
export async function liveSession(q: Queryable) {
  const a = (await q.query(`select a.id, a.tenant_id, a.reason, a.expires_at from admin.support_access a
    where a.status = 'open' and a.expires_at > now() order by a.opened_at desc limit 1`)).rows[0];
  if (!a) return null;
  const jobs = await q.query("select id, provider_key, error, attempts, status, created_at from platform.failed_jobs where tenant_id = $1 order by created_at desc limit 50", [a.tenant_id]);
  const use = await dailyUsage(q, a.tenant_id, 30, 50);
  const opName = await operationNames(q);
  const name = (await tenantNames(q, [a.tenant_id])).get(a.tenant_id) ?? "A removed business";
  return {
    id: a.id as string, tenantId: a.tenant_id as string, business: name, reason: a.reason as string, endsAt: a.expires_at as Date,
    jobs: jobs.rows.map((j) => ({ id: j.id as string, at: j.created_at as Date, error: j.error as string, attempts: Number(j.attempts), status: j.status as string })),
    usage: use.map((u) => ({ day: u.day, op: opName.get(u.operation) ?? u.operation, credits: u.credits })),
  };
}
