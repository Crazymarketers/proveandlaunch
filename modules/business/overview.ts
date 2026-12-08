import "server-only";
import type { Queryable } from "@/shared/db/client";
import * as Dir from "@/modules/identity/directory";
import { isTenantRole, ROLE_LABEL, TENANT_ROLES } from "@/modules/identity/permissions";
import * as Ledger from "@/modules/billing/ledger";
import * as Billing from "@/modules/billing/accounts";
import { stripeConnected } from "@/modules/billing/stripe";
import { actionLabel, priceBook, type PriceBook } from "@/modules/admin/console";
import { getBranding } from "./settings";
import { CREDIT_PACKS } from "./options";

/**
 * What the owner screens read, inside the owner's own tenant transaction. Sales numbers (deals, calls,
 * accounts) come from the sales module in Phase 3; until then those parts show their empty states.
 */

export async function shell(q: Queryable, tenantId: string, userId: string) {
  const p = (await Dir.getProfile(q, tenantId))!;
  return { business: p.name, me: (await Dir.userNames(q, [userId])).get(userId) ?? "", credits: await Ledger.balance(q, tenantId) };
}

const usedThisMonth = (q: Queryable, tenantId: string) => {
  const now = new Date();
  return Ledger.usedSince(q, tenantId, new Date(now.getFullYear(), now.getMonth(), 1));
};

export async function dashboard(q: Queryable, tenantId: string, userId: string) {
  const people = (await Dir.listPeople(q, tenantId)).filter((u) => u.status !== "disabled");
  const invites = await Dir.pendingInvitations(q, tenantId);
  const acct = await Billing.getAccount(q, tenantId);
  const brand = await getBranding(q, tenantId);
  const t = (await Dir.getTenant(q, tenantId))!;
  const plan = (await priceBook(q)).plans.find((x) => x.key === t.planKey);
  const p = (await Dir.getProfile(q, tenantId))!;
  return {
    invitedCount: invites.length + people.filter((u) => u.role !== "owner").length,
    hasLogo: !!brand.logoText,
    planName: plan?.name ?? "Starter",
    planChosen: !!acct.planChosenAt,
    trialEndsAt: acct.trialEndsAt,
    paymentFailedAt: acct.paymentFailedAt,
    requireMfa: p.requireMfa,
    noMfa: people.filter((u) => u.status === "active" && !u.mfa && u.role !== "owner").map((u) => ({ id: u.id, name: u.name })),
    invites: invites.map((i) => ({ id: i.id, name: i.name, role: roleName(i.role) })),
    credits: await Ledger.balance(q, tenantId),
    used: await usedThisMonth(q, tenantId),
    me: (await Dir.userNames(q, [userId])).get(userId) ?? "",
    activity: (await activity(q, tenantId, 6)),
  };
}

// ---------- Team ----------
export type TeamRow = { id: string; kind: "user" | "invite"; name: string; email: string; role: string; mfa: boolean | null; seen: Date | null; status: "Active" | "Invited" | "Expired" };

export async function team(q: Queryable, tenantId: string) {
  const users = (await Dir.listPeople(q, tenantId)).filter((u) => u.status === "active");
  const emails = new Map(await Promise.all(users.map(async (u) => [u.id, (await Dir.userEmail(q, u.id)) ?? ""] as const)));
  const invites = await Dir.pendingInvitations(q, tenantId);
  const now = new Date();
  const rows: TeamRow[] = [
    ...users.map((u): TeamRow => ({ id: u.id, kind: "user", name: u.name, email: emails.get(u.id)!, role: roleName(u.role), mfa: u.mfa, seen: u.lastLoginAt, status: "Active" })),
    ...invites.map((i): TeamRow => ({ id: i.id, kind: "invite", name: i.name, email: i.email, role: roleName(i.role), mfa: null, seen: null, status: i.expiresAt > now ? "Invited" : "Expired" })),
  ];
  const seats = (await Dir.getTenant(q, tenantId))!.seats;
  return { rows, seats, used: users.length + invites.filter((i) => i.expiresAt > now).length };
}
// Old audit rows and invites may still say cmo or sales (renamed in 0014).
const LEGACY_LABEL: Record<string, string> = { cmo: "Co-admin · Marketing", sales: "Sales rep" };
const roleName = (r: string) => (isTenantRole(r) ? ROLE_LABEL[r] : LEGACY_LABEL[r] ?? r);
const BUSINESS_ACTOR_ROLES = [...TENANT_ROLES, "cmo", "sales"];

export async function member(q: Queryable, tenantId: string, id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const others = (await team(q, tenantId)).rows.filter((r) => r.kind === "user" && r.id !== id).map((r) => ({ id: r.id, name: r.name, role: r.role }));
  const u = await Dir.getUser(q, id);
  if (u && u.tenantId === tenantId && u.status !== "disabled") {
    return { id: u.id, kind: "user" as const, name: u.name, email: (await Dir.userEmail(q, u.id)) ?? "", role: roleName(u.role), status: "Active" as const,
      mfa: u.mfa, seen: u.lastLoginAt, others };
  }
  const i = await Dir.getInvitation(q, id);
  if (i && i.tenantId === tenantId && (await Dir.pendingInvitations(q, tenantId)).some((x) => x.id === i.id)) {
    return { id: i.id, kind: "invite" as const, name: i.name, email: i.email, role: roleName(i.role), status: i.expiresAt > new Date() ? "Invited" as const : "Expired" as const,
      mfa: null, seen: null, others };
  }
  return null;
}

// ---------- Billing ----------
export async function billing(q: Queryable, tenantId: string) {
  const pb = await priceBook(q);
  const t = (await Dir.getTenant(q, tenantId))!;
  const plan = pb.plans.find((x) => x.key === t.planKey) ?? null;
  const acct = await Billing.getAccount(q, tenantId);
  const used = await usedThisMonth(q, tenantId);
  const last30 = await Ledger.usedSince(q, tenantId, new Date(Date.now() - 30 * 86_400_000));
  const seats = await Dir.seatsTaken(q, tenantId);
  const credits = await Ledger.balance(q, tenantId);
  const now = new Date();
  const trial = acct.trialEndsAt && acct.trialEndsAt > now ? acct.trialEndsAt : null;
  return {
    connected: stripeConnected(), plan, unit: pb.unit, used, usedMoney: used * pb.unit, credits, seats, seatLimit: t.seats,
    daysLeft: last30 > 0 ? Math.round(credits / (last30 / 30)) : null,
    trialEndsAt: trial, renewsOn: t.renewsOn, card: acct.cardLast4 ? { brand: acct.cardBrand ?? "Card", last4: acct.cardLast4 } : null,
    paymentFailedAt: acct.paymentFailedAt, failedAmountCents: acct.failedAmountCents,
    invoices: await Billing.listInvoices(q, tenantId),
  };
}

export async function plans(q: Queryable, tenantId: string): Promise<{ current: string | null; seatsUsed: number; plans: PriceBook["plans"]; connected: boolean }> {
  const pb = await priceBook(q);
  return { current: (await Dir.getTenant(q, tenantId))!.planKey, seatsUsed: await Dir.seatsTaken(q, tenantId), plans: pb.plans, connected: stripeConnected() };
}

const OP_LABELS: [string, string][] = [["lookup", "Find a contact"], ["verify", "Check an email or phone"], ["minute", "Call, per minute"], ["sms", "Send a text"], ["ai", "AI summary or draft"]];
export async function credits(q: Queryable, tenantId: string) {
  const pb = await priceBook(q);
  const ops = new Map(pb.ops.map((o) => [o.key, o.credits]));
  return {
    connected: stripeConnected(), balance: await Ledger.balance(q, tenantId), unit: pb.unit,
    packs: CREDIT_PACKS.map((n) => ({ credits: n, dollars: n * pb.unit })),
    ops: OP_LABELS.filter(([k]) => ops.has(k)).map(([k, l]) => ({ label: l, credits: ops.get(k)! })),
  };
}

// ---------- Settings ----------
export async function settings(q: Queryable, tenantId: string) {
  const p = (await Dir.getProfile(q, tenantId))!;
  const b = await getBranding(q, tenantId);
  return { name: p.name, website: p.website, industry: p.industry || "Other", logo: b.logoText, accent: b.accent, requireMfa: p.requireMfa,
    allowedDomain: p.allowedDomain, signOutAfter: p.sessionHours === 1 ? "1 hour" : "8 hours", keepRecordings: b.keepRecordings,
    closingRequestedAt: p.closingRequestedAt };
}

// ---------- Activity ----------
export type ActivityRow = { id: string; at: Date; who: string; action: string; detail: string };

/**
 * Platform-side entries a business may see about itself. Anything else ProveAndLaunch staff or the system did
 * (routing, partners, keys, jobs) can name data providers, which businesses never see (rule 4).
 */
const PLATFORM_VISIBLE = ["business.suspended", "business.reactivated", "business.deletion_started", "business.restored", "plan.changed", "seats.changed",
  "credits.added", "credits.corrected", "credits.refunded", "credits.promo_added", "credits.purchased", "owner.changed", "product.turned_on", "product.turned_off",
  "support_access.requested", "support_access.approved", "support_access.opened", "support_access.ended", "support_access.cancelled",
  "billing.payment_failed", "billing.card_updated"];

/** "Who did what in your business": this business's audit entries, newest first. RLS limits it to the business. */
export async function activity(q: Queryable, tenantId: string, limit = 500): Promise<ActivityRow[]> {
  const r = await q.query<{ id: string; at: Date; actor_user_id: string | null; actor_role: string | null; action: string; metadata: Record<string, string> | null }>(
    `select id::text, at, actor_user_id, actor_role, action, metadata from platform.audit_log
     where tenant_id = $1 and action <> 'security.permission_denied'
       and (actor_role = any($4::text[]) or action = any($3::text[]))
     order by at desc, id desc limit $2`, [tenantId, limit, PLATFORM_VISIBLE, BUSINESS_ACTOR_ROLES]);
  const names = await Dir.userNames(q, r.rows.map((x) => x.actor_user_id));
  return r.rows.map((a) => {
    const m = a.metadata ?? {};
    const detail = m.field && m.field !== "—" ? (m.before && m.before !== "—" ? `${m.field}: ${m.before} → ${m.after}` : m.after && m.after !== "—" ? `${m.field}: ${m.after}` : m.field) : "";
    return {
      id: a.id, at: a.at, action: m.label ?? actionLabel(a.action), detail,
      who: a.actor_role === "super_admin" ? "ProveAndLaunch staff" : a.actor_role === "system" || !a.actor_user_id ? "ProveAndLaunch" : names.get(a.actor_user_id) ?? "Someone who left",
    };
  });
}
