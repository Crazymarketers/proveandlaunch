/**
 * What the owner screens read, inside the owner's own tenant transaction. Sales numbers (deals, calls,
 * accounts) come from the sales module in Phase 3; until then those parts show their empty states.
 */
import "server-only";
import { aiCapStatus } from "@/platform/billing";
import { getAppBrand, hasUploadedLogo, shellBrand } from "./white-label";
import type { Queryable } from "@/shared/db/client";
import * as Dir from "@/platform/identity";
import { loginNames } from "@/platform/identity";
import { BUSINESS_ROLES, roleLabel, type Role } from "@/platform/identity";
import * as Ledger from "@/platform/billing";
import * as Billing from "@/platform/billing";
import { stripeConnected } from "@/platform/billing";
import { standing } from "@/platform/billing";
import { priceBook, type PriceBook } from "@/platform/admin";
import { actionLabel } from "@/platform/admin";
import { getBranding } from "./settings";
import { CREDIT_PACKS } from "./options";

/**
 * What every owner page's frame needs: business name, the person's name, credit balance, read-only state and
 * branding.
 */
export async function shell(q: Queryable, tenantId: string, userId: string) {
  const p = (await Dir.getProfile(q, tenantId))!;
  return { business: p.name, me: (await Dir.userNames(q, [userId])).get(userId) ?? "", credits: await Ledger.balance(q, tenantId),
    readOnly: (await standing(q, tenantId)).state === "read_only",
    // The branded app (white-label): null keeps the platform's own look.
    brand: shellBrand(await getAppBrand(q, tenantId)) };
}

const usedThisMonth = (q: Queryable, tenantId: string) => {
  const now = new Date();
  return Ledger.usedSince(q, tenantId, new Date(now.getFullYear(), now.getMonth(), 1));
};

/** The owner dashboard: team, open invites, credits, usage and recent activity. */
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
    // Done once there is an uploaded logo (Settings → Branding) or, as before, a short name for the logo.
    hasLogo: !!brand.logoText || await hasUploadedLogo(q, tenantId),
    planName: plan?.name ?? "Starter",
    planChosen: !!acct.planChosenAt,
    trialEndsAt: acct.trialEndsAt,
    paymentFailedAt: acct.paymentFailedAt, standing: await standing(q, tenantId),
    requireMfa: p.requireMfa,
    noMfa: people.filter((u) => u.status === "active" && !u.mfa && u.role !== "owner").map((u) => ({ id: u.id, name: u.name })),
    invites: invites.map((i) => ({ id: i.id, name: i.name, role: i.role })),
    credits: await Ledger.balance(q, tenantId),
    used: await usedThisMonth(q, tenantId),
    me: (await Dir.userNames(q, [userId])).get(userId) ?? "",
    activity: (await activity(q, tenantId, { limit: 6 })),
  };
}

// ---------- Team ----------
/** One row of the team page: a member or an open invitation. */
export type TeamRow = { id: string; kind: "user" | "invite"; name: string; email: string; role: string; mfa: boolean | null; seen: Date | null; status: "Active" | "Invited" | "Expired" };

/** Everyone on the team plus open invitations, and seat use. */
export async function team(q: Queryable, tenantId: string) {
  const users = (await Dir.listPeople(q, tenantId)).filter((u) => u.status === "active");
  // A username-only person shows their username (their stored address is internal and never shown).
  const emails = await loginNames(q, users.map((u) => u.id));
  const invites = await Dir.pendingInvitations(q, tenantId);
  const now = new Date();
  const rows: TeamRow[] = [
    ...users.map((u): TeamRow => ({ id: u.id, kind: "user", name: u.name, email: emails.get(u.id) ?? "", role: u.jobs.map(roleName).join(" + "), mfa: u.mfa, seen: u.lastLoginAt, status: "Active" })),
    ...invites.map((i): TeamRow => ({ id: i.id, kind: "invite", name: i.name, email: i.email, role: roleName(i.role), mfa: null, seen: null, status: i.expiresAt > now ? "Invited" : "Expired" })),
  ];
  const seats = (await Dir.getTenant(q, tenantId))!.seats;
  return { rows, seats, used: users.length + invites.filter((i) => i.expiresAt > now).length };
}
const roleName = (r: string) => roleLabel(r);

/** One team member for the member page, plus the people their accounts could move to. Null for an unknown id. */
export async function member(q: Queryable, tenantId: string, id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const others = (await team(q, tenantId)).rows.filter((r) => r.kind === "user" && r.id !== id).map((r) => ({ id: r.id, name: r.name, role: r.role }));
  const u = await Dir.getUser(q, id);
  if (u && u.tenantId === tenantId && u.status !== "disabled") {
    return { id: u.id, kind: "user" as const, name: u.name, email: (await loginNames(q, [u.id])).get(u.id) ?? "", role: roleName(u.role), jobs: u.jobs, status: "Active" as const,
      mfa: u.mfa, seen: u.lastLoginAt, others, roleKey: u.role, services: u.services, partsOff: u.partsOff };
  }
  const i = await Dir.getInvitation(q, id);
  if (i && i.tenantId === tenantId && (await Dir.pendingInvitations(q, tenantId)).some((x) => x.id === i.id)) {
    return { id: i.id, kind: "invite" as const, name: i.name, email: i.email, role: roleName(i.role), jobs: [i.role as Role], status: i.expiresAt > new Date() ? "Invited" as const : "Expired" as const,
      mfa: null, seen: null, others, roleKey: i.role, services: null, partsOff: [] };
  }
  return null;
}

// ---------- Billing ----------
/** The billing page: plan, seats, renewal, card and invoices. */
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
    paymentFailedAt: acct.paymentFailedAt, failedAmountCents: acct.failedAmountCents, standing: await standing(q, tenantId),
    periodEnd: acct.currentPeriodEnd, hasCustomer: !!acct.stripeCustomerId,
    usage: (await Ledger.usageByOp(q, tenantId, new Date(now.getFullYear(), now.getMonth(), 1), new Date(now.getFullYear(), now.getMonth() + 1, 1)))
      .map((u) => ({ ...Ledger.usageKind(u.op), op: u.op, count: u.units, credits: u.credits })),
    invoices: await Billing.listInvoices(q, tenantId),
    aiCap: await aiCapStatus(q, tenantId),
  };
}

/** The plans page: the current plan, seats used and every published plan. */
export async function plans(q: Queryable, tenantId: string): Promise<{ current: string | null; seatsUsed: number; plans: PriceBook["plans"]; connected: boolean }> {
  const pb = await priceBook(q);
  return { current: (await Dir.getTenant(q, tenantId))!.planKey, seatsUsed: await Dir.seatsTaken(q, tenantId), plans: pb.plans, connected: stripeConnected() };
}

const OP_LABELS: [string, string][] = [["lookup", "Find a contact"], ["phone_lookup", "Find a phone number"], ["verify", "Check an email or phone"], ["minute", "Call, per minute"], ["sms", "Send a text"], ["ai", "AI brief or draft"],
  ["ai_summary", "AI call summary"], ["signals", "Find companies with signals, per company"], ["number", "Phone number, per month"],
  ["sequence_emails", "Emails from the shared sequence account, per 10"], ["text_registration", "Texting registration"], ["text_registration_monthly", "Texting registration, per month"]];
/** The credits page: balance, packs and what each operation costs. */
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
/** The settings page: profile, branding and security rules. */
export async function settings(q: Queryable, tenantId: string) {
  const p = (await Dir.getProfile(q, tenantId))!;
  const b = await getBranding(q, tenantId);
  return { name: p.name, website: p.website, industry: p.industry || "Other", logo: b.logoText, accent: b.accent, requireMfa: p.requireMfa,
    allowedDomain: p.allowedDomain, signOutAfter: p.sessionHours === 1 ? "1 hour" : "8 hours", keepRecordings: b.keepRecordings,
    closingRequestedAt: p.closingRequestedAt };
}

// ---------- Activity ----------
/** One entry in the business's own activity feed. */
export type ActivityRow = { id: string; at: Date; who: string; action: string; detail: string; whoId: string | null };

/**
 * Platform-side entries a business may see about itself. Anything else ProveAndLaunch staff or the system did
 * (routing, partners, keys, jobs) can name data providers, which businesses never see (rule 4).
 */
const PLATFORM_VISIBLE = ["business.suspended", "business.reactivated", "business.deletion_started", "business.restored", "plan.changed", "seats.changed",
  "credits.added", "credits.corrected", "credits.refunded", "credits.promo_added", "credits.purchased", "owner.changed", "product.turned_on", "product.turned_off",
  "support_access.requested", "support_access.approved", "support_access.opened", "support_access.ended", "support_access.cancelled", "support_access.refused",
  "billing.payment_failed", "billing.card_updated", "billing.subscription_changed", "billing.payment_recovered"];

/**
 * "Who did what in your business": this business's audit entries, newest first. RLS limits it to the business.
 * Everyone in the business is included, whatever their role (the owner asked to see all their people's work,
 * 2026-12-20; before that the list named only the first four roles and missed managers, co-admins and research).
 * `who` narrows to one person and `days` to a recent period, both in SQL so the newest `limit` rows are the right ones.
 */
export async function activity(q: Queryable, tenantId: string, opts: { who?: string | null; days?: number | null; limit?: number } = {}): Promise<ActivityRow[]> {
  const who = opts.who && /^[0-9a-f-]{36}$/i.test(opts.who) ? opts.who : null;
  const r = await q.query<{ id: string; at: Date; actor_user_id: string | null; actor_role: string | null; action: string; metadata: Record<string, string> | null }>(
    `select id::text, at, actor_user_id, actor_role, action, metadata from platform.audit_log
     where tenant_id = $1 and action <> 'security.permission_denied'
       and (actor_role = any($4::text[]) or action = any($3::text[]))
       and ($5::uuid is null or actor_user_id = $5)
       and ($6::int is null or at >= now() - make_interval(days => $6))
     order by at desc, id desc limit $2`, [tenantId, opts.limit ?? 500, PLATFORM_VISIBLE, BUSINESS_ROLES, who, opts.days ?? null]);
  const names = await Dir.userNames(q, r.rows.map((x) => x.actor_user_id));
  return r.rows.map((a) => {
    const m = a.metadata ?? {};
    const detail = m.field && m.field !== "—" ? (m.before && m.before !== "—" ? `${m.field}: ${m.before} → ${m.after}` : m.after && m.after !== "—" ? `${m.field}: ${m.after}` : m.field) : "";
    return {
      id: a.id, at: a.at, action: m.label ?? actionLabel(a.action), detail, whoId: a.actor_role === "super_admin" || a.actor_role === "system" ? null : a.actor_user_id,
      who: a.actor_role === "super_admin" ? "Prove and Launch staff" : a.actor_role === "system" || !a.actor_user_id ? "Prove and Launch" : names.get(a.actor_user_id) ?? "Someone who left",
    };
  });
}

/** What one person did in a period, counted from the audit log: the owner's quick report on Team → person. */
export type PersonWork = { days: number; calls: number; texts: number; smsSends: number; emails: number; meetings: number; research: number; other: number; lastAt: Date | null };
/** Which audit actions count as which kind of work. Everything else they did counts as "other". */
const WORK_KINDS: Record<Exclude<keyof PersonWork, "days" | "other" | "lastAt">, readonly string[]> = {
  // texts are one-to-one Launch texts; smsSends are SMS campaigns the person started from the SMS area (/sms).
  calls: ["call.started"], texts: ["text.sent"], smsSends: ["sms.campaign_started"], emails: ["mailbox.email_sent", "lead.emailed", "sequence.started"], meetings: ["meeting.booked"],
  research: ["research.experiment_run", "research.experiment_created", "research.rerun_started", "research.outcome_started"],
};

/** Counts one person's work over the last `days` days, in one grouped query (indexed on tenant, person and time, 0090). */
export async function personWork(q: Queryable, tenantId: string, userId: string, days = 30): Promise<PersonWork> {
  const r = await q.query<{ action: string; n: string; last_at: Date }>(
    `select action, count(*)::text n, max(at) last_at from platform.audit_log
     where tenant_id = $1 and actor_user_id = $2 and at >= now() - make_interval(days => $3) and action <> 'security.permission_denied'
     group by action`, [tenantId, userId, days]);
  const out: PersonWork = { days, calls: 0, texts: 0, smsSends: 0, emails: 0, meetings: 0, research: 0, other: 0, lastAt: null };
  for (const row of r.rows) {
    const kind = (Object.keys(WORK_KINDS) as (keyof typeof WORK_KINDS)[]).find((k) => WORK_KINDS[k].includes(row.action));
    out[kind ?? "other"] += Number(row.n);
    if (!out.lastAt || row.last_at > out.lastAt) out.lastAt = row.last_at;
  }
  return out;
}
