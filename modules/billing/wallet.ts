/**
 * The wallet (BetaSMS spec phase 2, migration 0096): top-ups in local money through a partner's hosted page, promo
 * codes, referral rewards, the wallet history a business downloads, and console credits that wait for a second person.
 *
 * Billing owns the money; the SMS area (modules/messaging/wallet.ts) and the console (modules/admin) call these
 * functions with their own transaction, after checking the person's permission. Nothing here trusts an amount from a
 * browser: credits are fixed when the payment page opens, and they are added only after the partner itself confirms
 * the exact amount and currency, once, whichever of the webhook or the return page reports it first.
 */
import "server-only";
import { randomBytes } from "node:crypto";
import type { Queryable } from "@/shared/db/client";
import { SYSTEM_USER_ID, withAnonymous, withPlatform, withSystem } from "@/shared/db/tenant";
import { audit } from "@/shared/security/audit";
import { publish } from "@/shared/events/outbox";
import { openSystemIncident } from "@/modules/admin/alerts";
import * as Ledger from "./ledger";
import { assertCan, type Actor } from "@/modules/identity/permissions";
import { tenantNames, userNames } from "@/modules/identity/directory";
import { kycLimit } from "@/modules/identity/kyc";
import { GATEWAY_LABEL, GatewayUnavailable, connectedGateways, topupGateway, type GatewayKey, type Verified } from "./gateways";


/**
 * A waiting top-up is asked about again for this long (a bank transfer or USSD payment can take hours), then marked
 * expired, after one last check with the partner. A partner that later reports it paid still gets it credited.
 */
export const TOPUP_EXPIRES_HOURS = 72;

/** The platform's top-up limits and referral share, as the business's wallet page shows them. */
export type WalletRules = { minTopupMinor: number; maxTopupMinor: number; referralPct: number };
/** Reads the limits (definer function: the settings row itself is platform-only). */
export async function walletRules(q: Queryable): Promise<WalletRules> {
  const r = (await q.query<{ min_topup_minor: string; max_topup_minor: string; referral_pct: string }>("select * from billing.my_wallet_rules()")).rows[0];
  return { minTopupMinor: Number(r.min_topup_minor), maxTopupMinor: Number(r.max_topup_minor), referralPct: Number(r.referral_pct) };
}

/** What a promo code would add to one top-up (nothing is claimed until the money arrives). */
export type PromoPreview = { bonus: number; label: string | null; codeOk: boolean };
/** The best promo for a top-up: the typed code or the best automatic one (spec rule XII: applied automatically). */
export async function previewPromo(q: Queryable, tenantId: string, p: { code: string | null; currency: string; amountMinor: number; credits: number }): Promise<PromoPreview> {
  const r = (await q.query<{ bonus: number; label: string | null; code_ok: boolean }>("select bonus, label, code_ok from billing.promo_for($1, $2, $3, $4, $5)",
    [tenantId, p.code, p.currency, p.amountMinor, p.credits])).rows[0];
  return { bonus: Number(r?.bonus ?? 0), label: r?.label ?? null, codeOk: r?.code_ok ?? true };
}

/** One top-up as the wallet page lists it. */
export type TopupRow = { id: string; reference: string; gateway: GatewayKey; currency: string; amountMinor: number; credits: number; bonusCredits: number; status: "pending" | "paid" | "failed" | "expired" | "mismatch"; createdAt: Date; paidAt: Date | null };
const TOPUP_COLS = "id, reference, gateway, currency, amount_minor, credits, bonus_credits, status, created_at, paid_at";
const toTopup = (r: Record<string, unknown>): TopupRow => ({ id: String(r.id), reference: String(r.reference), gateway: r.gateway as GatewayKey, currency: String(r.currency),
  amountMinor: Number(r.amount_minor), credits: Number(r.credits), bonusCredits: Number(r.bonus_credits), status: r.status as TopupRow["status"],
  createdAt: r.created_at as Date, paidAt: (r.paid_at as Date | null) ?? null });

/** A business's recent top-ups (RLS keeps them to the caller's business). */
export async function recentTopups(q: Queryable, tenantId: string, limit = 20): Promise<TopupRow[]> {
  return (await q.query(`select ${TOPUP_COLS} from billing.topups where tenant_id = $1 order by created_at desc limit $2`, [tenantId, limit])).rows.map(toTopup);
}

/**
 * Credits a business bought or is paying for on the top-up page since a time: paid top-ups and ones still waiting for
 * the partner (so several payment pages opened at once all count). For the ID check level's 30-day limit (0098).
 */
export async function creditsBoughtSince(q: Queryable, tenantId: string, since: Date): Promise<number> {
  return Number((await q.query<{ n: string }>(`select coalesce(sum(credits), 0)::bigint n from billing.topups
    where tenant_id = $1 and created_at >= $2 and status in ('paid','pending','mismatch')`, [tenantId, since])).rows[0].n);
}

/**
 * Records a new top-up with the credits it buys (step 1 of starting one, in the business's transaction). The reference
 * is 96 random bits, so a webhook can find the business without anyone signed in and nobody can guess another
 * business's payment. The partner's page is opened afterwards, outside the transaction (openTopupPage).
 */
export async function createTopup(q: Queryable, p: { tenantId: string; userId: string; gateway: GatewayKey; currency: string; amountMinor: number; credits: number; promoCode: string | null }): Promise<string> {
  if (!topupGateway(p.gateway)) throw new GatewayUnavailable(`${p.gateway} not connected`);
  const reference = `pl_${randomBytes(12).toString("hex")}`;
  await q.query(`insert into billing.topups(tenant_id, gateway, reference, currency, amount_minor, credits, promo_code, created_by) values ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [p.tenantId, p.gateway, reference, p.currency, p.amountMinor, p.credits, p.promoCode, p.userId]);
  await audit(q, { action: "wallet.topup_started", targetType: "topup", targetId: reference,
    metadata: { field: "Wallet", before: "—", after: `${p.currency} ${(p.amountMinor / 100).toFixed(2)} for ${p.credits} credits`, label: `Top-up started with ${GATEWAY_LABEL[p.gateway]}`, promo: p.promoCode } });
  return reference;
}

/**
 * Opens the partner's page for a recorded top-up (step 2, no transaction held while the partner answers). If the
 * partner doesn't answer, the top-up stays waiting and expires; nothing was charged.
 */
export async function openTopupPage(p: { gateway: GatewayKey; reference: string; currency: string; amountMinor: number; email: string; returnUrl: string }): Promise<string> {
  const g = topupGateway(p.gateway);
  if (!g) throw new GatewayUnavailable(`${p.gateway} not connected`);
  return g.start({ reference: p.reference, amountMinor: p.amountMinor, currency: p.currency, email: p.email,
    returnUrl: `${p.returnUrl}${p.returnUrl.includes("?") ? "&" : "?"}topup=${p.reference}` }, AbortSignal.timeout(20_000));
}

/** How settling a top-up went. */
export type Applied = { status: "paid" | "pending" | "failed" | "mismatch" | "unknown"; credits: number; bonus: number; fresh: boolean };
const none = (status: Applied["status"]): Applied => ({ status, credits: 0, bonus: 0, fresh: false });

/**
 * Settles one top-up once, whichever of the webhook, the return page and the scheduled check comes first. Asks the
 * partner first, with no transaction open (S-255), then locks the row and adds the credits only if the partner says
 * paid with exactly the amount and currency recorded when the page opened, so nobody gets more credits than they paid
 * for. A top-up marked failed or expired is still credited if the partner later says paid (a late bank transfer).
 * Then the promo is claimed (once per business) and, on a first paid top-up, the referrer is rewarded.
 *
 * Runs as the system inside the business (only the system or the platform may record how a top-up ended, S-250):
 * callers check the person first.
 */
export async function settleTopup(tenantId: string, reference: string): Promise<Applied> {
  const row = await withSystem(tenantId, async (q) => (await q.query(`select ${TOPUP_COLS} from billing.topups where reference = $1 and tenant_id = $2`, [reference, tenantId])).rows[0]);
  if (!row) return none("unknown");
  const before = toTopup(row);
  if (before.status === "paid") return { status: "paid", credits: before.credits, bonus: before.bonusCredits, fresh: false };
  if (before.status === "mismatch") return none("mismatch");
  const g = topupGateway(before.gateway);
  if (!g) return none(before.status === "pending" ? "pending" : "failed");
  const v = await g.verify(reference, AbortSignal.timeout(20_000));
  return withSystem(tenantId, (q) => applyVerified(q, tenantId, reference, v));
}

async function applyVerified(q: Queryable, tenantId: string, reference: string, v: Verified): Promise<Applied> {
  const row = (await q.query(`select ${TOPUP_COLS}, promo_code from billing.topups where reference = $1 and tenant_id = $2 for update`, [reference, tenantId])).rows[0];
  if (!row) return none("unknown");
  const t = toTopup(row);
  if (t.status === "paid") return { status: "paid", credits: t.credits, bonus: t.bonusCredits, fresh: false };
  if (t.status === "mismatch") return none("mismatch");
  if (v.reference && v.reference !== reference) return none(t.status === "pending" ? "pending" : "failed");
  if (v.status === "pending") return none(t.status === "pending" ? "pending" : "failed");
  if (v.status === "failed") {
    if (t.status !== "pending") return none("failed");
    await q.query("update billing.topups set status = 'failed', provider_ref = $2 where id = $1", [t.id, v.providerRef]);
    await audit(q, { action: "wallet.topup_failed", targetType: "topup", targetId: reference, metadata: { field: "Wallet", before: "Waiting", after: "Not paid", label: "Top-up not paid" } });
    return { ...none("failed"), fresh: true };
  }
  if (v.amountMinor !== t.amountMinor || v.currency.toUpperCase() !== t.currency) {
    // Paid, but not what this top-up asked for: no credits, and it is set aside (final) so the alert goes out once
    // (S-256). The super admin sorts it out with the partner and the business.
    await q.query("update billing.topups set status = 'mismatch', provider_ref = $2 where id = $1", [t.id, v.providerRef]);
    await audit(q, { action: "wallet.topup_mismatch", targetType: "topup", targetId: reference,
      metadata: { field: "Wallet", before: `${t.currency} ${t.amountMinor}`, after: `${v.currency} ${v.amountMinor}`, label: "Top-up amount didn’t match; no credits added" } });
    await withPlatform({ userId: SYSTEM_USER_ID }, (pq) => openSystemIncident(pq, { title: "A top-up was paid with a different amount", affected: ["Payments"],
      summary: `Top-up ${reference} expected ${t.currency} ${t.amountMinor} (minor units) and the partner reports ${v.currency} ${v.amountMinor}. No credits were added.` }));
    return { ...none("mismatch"), fresh: true };
  }
  const late = t.status !== "pending";
  // A late payment (marked failed or expired) no longer counted towards the ID check limit, so check it again now
  // (finding S-274): over the limit, it is set aside for a person instead of credited.
  if (late) {
    const limit = await kycLimit(q, tenantId);
    if (limit !== null && (await creditsBoughtSince(q, tenantId, new Date(Date.now() - 30 * 86_400_000))) + t.credits > limit) {
      await q.query("update billing.topups set status = 'mismatch', provider_ref = $2 where id = $1", [t.id, v.providerRef]);
      await audit(q, { action: "wallet.topup_over_limit", targetType: "topup", targetId: reference,
        metadata: { field: "Wallet", before: "Not paid", after: "Being checked", label: "Late payment over the ID check limit; no credits added yet" } });
      await withPlatform({ userId: SYSTEM_USER_ID }, (pq) => openSystemIncident(pq, { title: "A late top-up passed the ID check limit", affected: ["Payments"],
        summary: `Top-up ${reference} was paid after it was marked not paid, and crediting it would pass the business's 30-day ID check limit. No credits were added.` }));
      return { ...none("mismatch"), fresh: true };
    }
  }
  await q.query("update billing.topups set status = 'paid', paid_at = now(), provider_ref = $2 where id = $1", [t.id, v.providerRef]);
  const added = await Ledger.addPurchase(q, { tenantId, credits: t.credits, ref: `topup:${reference}`, reason: `Wallet top-up (${GATEWAY_LABEL[t.gateway]})`, actorUserId: null });
  if (!added) return { status: "paid", credits: t.credits, bonus: 0, fresh: false };
  let bonus = 0;
  const best = (await q.query<{ promo_id: string | null; label: string | null }>("select promo_id, label from billing.promo_for($1, $2, $3, $4, $5)",
    [tenantId, row.promo_code ?? null, t.currency, t.amountMinor, t.credits])).rows[0];
  if (best?.promo_id) {
    bonus = Number((await q.query<{ b: number }>("select billing.claim_promo($1, $2, $3, $4) b", [best.promo_id, tenantId, t.id, t.credits])).rows[0].b);
    if (bonus > 0) {
      await q.query("update billing.topups set promo_id = $2, bonus_credits = $3 where id = $1", [t.id, best.promo_id, bonus]);
      await Ledger.addEntry(q, { tenantId, delta: bonus, reason: `Promo bonus: ${best.label ?? "top-up bonus"}`, kind: "promo", actorUserId: null });
    }
  }
  const referral = Number((await q.query<{ c: number }>("select billing.reward_referral($1, $2) c", [tenantId, t.id])).rows[0].c);
  await audit(q, { action: "wallet.topup_paid", targetType: "topup", targetId: reference,
    metadata: { field: "Credits", before: "—", after: `+${t.credits}${bonus ? ` and ${bonus} bonus` : ""}`, label: `Top-up paid: ${t.credits.toLocaleString("en-US")} credits${late ? " (after it was marked not paid)" : ""}`, referralReward: referral || undefined } });
  await publish(q, { type: "credits.purchased", tenantId, payload: { businessId: tenantId, credits: t.credits, amountCents: 0, currency: t.currency, amountMinor: t.amountMinor } });
  return { status: "paid", credits: t.credits, bonus, fresh: true };
}

/**
 * A partner's webhook: checks the partner's signature on the raw body, finds the business from the reference, and
 * settles the top-up (asking the partner again). Anything unsigned or unknown is ignored.
 */
export async function topupWebhook(gateway: GatewayKey, body: string, headers: Headers): Promise<"bad_signature" | "ignored" | Applied["status"]> {
  const g = topupGateway(gateway);
  if (!g) return "ignored";
  const reference = g.webhookReference(body, headers);
  if (reference === null) return "bad_signature";
  const tenantId = await withAnonymous(async (q) => (await q.query<{ t: string | null }>("select billing.topup_tenant($1) t", [reference])).rows[0].t);
  if (!tenantId) return "ignored";
  return (await settleTopup(tenantId, reference)).status;
}

/**
 * Asks the partner again about top-ups still waiting (scheduled job), so credits arrive even if a webhook was lost and
 * the person closed the tab. Oldest first, a few per run.
 */
export async function recheckTopups(max = 20): Promise<{ checked: number; paid: number }> {
  const due = await withPlatform({ userId: SYSTEM_USER_ID }, async (q) => (await q.query<{ tenant_id: string; reference: string }>(
    `select tenant_id, reference from billing.topups where status = 'pending' and created_at < now() - interval '2 minutes'
     order by created_at limit $1`, [max])).rows);
  let paid = 0;
  for (const d of due) {
    try {
      if ((await settleTopup(d.tenant_id, d.reference)).status === "paid") paid++;
    } catch (e) {
      // A partner that isn't answering is tried again next run; nothing is charged twice (settling is once only).
      console.warn(JSON.stringify({ level: "warn", msg: "top-up recheck failed", error: (e as Error).message.slice(0, 200) }));
    }
  }
  return { checked: due.length, paid };
}

/**
 * Marks top-ups still waiting after TOPUP_EXPIRES_HOURS as expired (scheduled job), each only after one last check with
 * the partner, so a payment that cleared is credited rather than expired (S-249).
 */
export async function expireTopups(max = 20): Promise<number> {
  const old = await withPlatform({ userId: SYSTEM_USER_ID }, async (q) => (await q.query<{ tenant_id: string; reference: string }>(
    `select tenant_id, reference from billing.topups where status = 'pending' and created_at < now() - make_interval(hours => $1) order by created_at limit $2`,
    [TOPUP_EXPIRES_HOURS, max])).rows);
  let expired = 0;
  for (const d of old) {
    let still = true;
    try { still = (await settleTopup(d.tenant_id, d.reference)).status === "pending"; }
    catch { still = true; } // the partner didn't answer: nothing was confirmed, so it expires; a later webhook still credits it
    if (still) expired += (await withSystem(d.tenant_id, (q) => q.query("update billing.topups set status = 'expired' where reference = $1 and status = 'pending'", [d.reference]))).rowCount ?? 0;
  }
  return expired;
}


// ---------- Wallet history ----------

/** One line of the wallet history: every credit movement, usage included. */
export type WalletLine = { id: string; at: Date; delta: number; kind: string; reason: string };
/** A page of the business's wallet history, newest first (keyset on id, so pages don't shift as lines are added). */
export async function walletHistory(q: Queryable, tenantId: string, p: { before?: string | null; limit: number; from?: Date | null; to?: Date | null }): Promise<WalletLine[]> {
  const r = await q.query<{ id: string; created_at: Date; delta: number; kind: string; reason: string }>(
    `select l.id::text, created_at, delta, kind, reason from billing.credit_ledger l where tenant_id = $1
       and ($2::bigint is null or l.id < $2::bigint) and ($3::timestamptz is null or created_at >= $3) and ($4::timestamptz is null or created_at < $4)
     order by l.id desc limit $5`, [tenantId, p.before ?? null, p.from ?? null, p.to ?? null, p.limit]);
  return r.rows.map((x) => ({ id: x.id, at: x.created_at, delta: Number(x.delta), kind: x.kind, reason: x.reason }));
}

// ---------- Referrals ----------

const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O or 1/I, so a code read aloud can't be mistyped
/** The business's referral code, made the first time it's asked for. */
export async function myReferralCode(q: Queryable, tenantId: string): Promise<string> {
  const have = (await q.query<{ code: string }>("select code from billing.referral_codes where tenant_id = $1", [tenantId])).rows[0];
  if (have) return have.code;
  for (let i = 0; i < 5; i++) {
    const b = randomBytes(8);
    const code = Array.from(b, (x) => CODE_CHARS[x % CODE_CHARS.length]).join("");
    const r = await q.query<{ code: string }>("insert into billing.referral_codes(tenant_id, code) values ($1, $2) on conflict do nothing returning code", [tenantId, code]);
    if (r.rows[0]) return r.rows[0].code;
    const again = (await q.query<{ code: string }>("select code from billing.referral_codes where tenant_id = $1", [tenantId])).rows[0];
    if (again) return again.code;
  }
  throw new Error("couldn't make a referral code");
}
/** How many businesses signed up with this business's code, and what they earned it. */
export async function myReferrals(q: Queryable, tenantId: string): Promise<{ joined: number; rewarded: number; credits: number }> {
  const r = (await q.query<{ joined: number; rewarded: number; credits: number }>(`select count(*)::int joined, count(rewarded_at)::int rewarded, coalesce(sum(reward_credits), 0)::int credits
    from billing.referrals where referrer_tenant_id = $1`, [tenantId])).rows[0];
  return { joined: r.joined, rewarded: r.rewarded, credits: r.credits };
}
/**
 * Records that a new business signed up with a referral code (in the sign-up transaction, acting as the new owner).
 * A code that doesn't exist, or the business's own, is ignored: sign-up never fails over a referral.
 */
export async function recordReferral(q: Queryable, tenantId: string, code: string | null | undefined): Promise<boolean> {
  const c = String(code ?? "").trim().toUpperCase();
  if (!/^[A-Z0-9]{8}$/.test(c)) return false;
  // The definer function checks the code, refuses the business's own, and only works before any top-up (S-252).
  const done = (await q.query<{ ok: boolean }>("select billing.record_referral($1) ok", [c])).rows[0].ok;
  if (done) await audit(q, { action: "wallet.referral_recorded", targetType: "business", targetId: tenantId, metadata: { label: "Signed up with a referral code" } });
  return done;
}

// ---------- Super admin: settings, promo codes, top-ups ----------

/** The wallet settings row (platform transaction). */
export async function walletSettings(q: Queryable) {
  const r = (await q.query("select min_topup_minor, max_topup_minor, referral_pct, referral_cap_credits, second_approval_over from billing.wallet_settings")).rows[0];
  return { minTopupMinor: Number(r.min_topup_minor), maxTopupMinor: Number(r.max_topup_minor), referralPct: Number(r.referral_pct),
    referralCapCredits: Number(r.referral_cap_credits), secondApprovalOver: Number(r.second_approval_over) };
}
/** Wallet settings as the super admin saves them. */
export type WalletSettings = Awaited<ReturnType<typeof walletSettings>>;
/** Saves the wallet settings (platform transaction; the caller audits). */
export async function saveWalletSettings(q: Queryable, s: WalletSettings, userId: string): Promise<void> {
  await q.query(`update billing.wallet_settings set min_topup_minor = $1, max_topup_minor = $2, referral_pct = $3, referral_cap_credits = $4, second_approval_over = $5,
    updated_by = $6, updated_at = now()`, [s.minTopupMinor, s.maxTopupMinor, s.referralPct, s.referralCapCredits, s.secondApprovalOver, userId]);
}

/** One promo code as the console lists it. */
export type PromoRow = { id: string; code: string | null; label: string; kind: "percent" | "credits"; value: number; currency: string; minAmountMinor: number;
  maxUses: number | null; uses: number; auto: boolean; startsAt: Date; endsAt: Date | null; active: boolean };
/** Every promo code, newest first (platform transaction). */
export async function listPromos(q: Queryable): Promise<PromoRow[]> {
  return (await q.query("select * from billing.promo_codes order by created_at desc limit 200")).rows.map((r) => ({ id: r.id, code: r.code, label: r.label, kind: r.kind,
    value: Number(r.value), currency: r.currency, minAmountMinor: Number(r.min_amount_minor), maxUses: r.max_uses === null ? null : Number(r.max_uses), uses: Number(r.uses),
    auto: r.auto, startsAt: r.starts_at, endsAt: r.ends_at, active: r.active }));
}
/** A new promo code (platform transaction; the caller audits). Returns its id, or null when the code is taken. */
export async function createPromo(q: Queryable, p: Omit<PromoRow, "id" | "uses" | "active">, userId: string): Promise<string | null> {
  const r = await q.query<{ id: string }>(`insert into billing.promo_codes(code, label, kind, value, currency, min_amount_minor, max_uses, auto, starts_at, ends_at, created_by)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) on conflict (code) do nothing returning id`,
    [p.code, p.label, p.kind, p.value, p.currency, p.minAmountMinor, p.maxUses, p.auto, p.startsAt, p.endsAt, userId]);
  return r.rows[0]?.id ?? null;
}
/** Switches a promo on or off (platform transaction). Returns its code or label, or null if there's no such promo. */
export async function setPromoActive(q: Queryable, id: string, active: boolean): Promise<string | null> {
  const r = await q.query<{ name: string }>("update billing.promo_codes set active = $2 where id = $1 returning coalesce(code, label) name", [id, active]);
  return r.rows[0]?.name ?? null;
}
/** Every business's recent top-ups (console), newest first. */
export async function allTopups(q: Queryable, limit = 50): Promise<(TopupRow & { tenantId: string })[]> {
  return (await q.query(`select ${TOPUP_COLS}, tenant_id from billing.topups order by created_at desc limit $1`, [limit])).rows.map((r) => ({ ...toTopup(r), tenantId: String(r.tenant_id) }));
}

// ---------- Console credits that need a second person ----------

/** One console credit waiting for a second platform staff member. */
export type CreditRequest = { id: string; tenantId: string; kind: "add" | "promo"; amount: number; reason: string; whySecond: "large" | "again"; maker: string; createdAt: Date };
/** Why a console credit needs a second person, or null when one person may add it. */
export async function needsSecondPerson(q: Queryable, tenantId: string, amount: number): Promise<"large" | "again" | null> {
  // One console credit to a business at a time, so two at the same moment can't both see "none in the last day" (S-257).
  await q.query("select pg_advisory_xact_lock(hashtextextended('billing.manual_credit:' || $1::text, 0))", [tenantId]);
  const s = await walletSettings(q);
  if (amount > s.secondApprovalOver) return "large";
  // Spec: "a second admin approves re-credits": a business credited by hand in the last day needs a second person.
  const again = (await q.query("select 1 from billing.credit_ledger where tenant_id = $1 and kind in ('purchase','promo') and actor_user_id is not null and created_at > now() - interval '24 hours' limit 1", [tenantId])).rowCount;
  return again ? "again" : null;
}
/** Records a console credit that waits for a second person (platform transaction). */
export async function requestCredit(q: Queryable, p: { tenantId: string; kind: "add" | "promo"; amount: number; reason: string; whySecond: "large" | "again"; maker: string }): Promise<string> {
  return (await q.query<{ id: string }>("insert into billing.credit_requests(tenant_id, kind, amount, reason, why_second, maker) values ($1,$2,$3,$4,$5,$6) returning id",
    [p.tenantId, p.kind, p.amount, p.reason, p.whySecond, p.maker])).rows[0].id;
}
/** Console credits still waiting, oldest first. */
export async function pendingCredits(q: Queryable): Promise<CreditRequest[]> {
  return (await q.query("select * from billing.credit_requests where status = 'pending' order by created_at limit 100")).rows.map((r) => ({ id: r.id, tenantId: r.tenant_id,
    kind: r.kind, amount: Number(r.amount), reason: r.reason, whySecond: r.why_second, maker: r.maker, createdAt: r.created_at }));
}
/**
 * Decides a waiting credit, locked so two people can't both approve it. The maker can only cancel their own; anyone
 * else approves or refuses. Returns the request as it was, or null when it isn't waiting any more.
 */
export async function decideCredit(q: Queryable, id: string, userId: string, decision: "approved" | "refused" | "cancelled"): Promise<CreditRequest | null> {
  const r = (await q.query("select * from billing.credit_requests where id = $1 and status = 'pending' for update", [id])).rows[0];
  if (!r) return null;
  if (decision === "cancelled" ? r.maker !== userId : r.maker === userId) return null;
  await q.query("update billing.credit_requests set status = $2, checker = $3, decided_at = now() where id = $1", [id, decision, decision === "cancelled" ? null : userId]);
  return { id: r.id, tenantId: r.tenant_id, kind: r.kind, amount: Number(r.amount), reason: r.reason, whySecond: r.why_second, maker: r.maker, createdAt: r.created_at };
}

// ---------- The console's wallet page ----------

/** Everything the console's wallet page shows, with business and staff names. */
export type WalletConsole = {
  settings: WalletSettings; promos: PromoRow[];
  pending: (CreditRequest & { business: string; makerName: string; mine: boolean })[];
  topups: (TopupRow & { business: string })[];
  connected: GatewayKey[];
};
/** The console's wallet page (super admin, business.manage_all checked here on the server). */
export async function walletConsole(actor: Actor): Promise<WalletConsole> {
  assertCan(actor, "business.manage_all");
  return withPlatform({ userId: actor.userId }, async (q) => {
    const [settings, promos, pending, topups] = [await walletSettings(q), await listPromos(q), await pendingCredits(q), await allTopups(q)];
    const names = await tenantNames(q, [...pending.map((p) => p.tenantId), ...topups.map((t) => t.tenantId)]);
    const people = await userNames(q, pending.map((p) => p.maker));
    return {
      settings, promos, connected: connectedGateways(),
      pending: pending.map((p) => ({ ...p, business: names.get(p.tenantId) ?? "A deleted business", makerName: people.get(p.maker) ?? "Platform staff", mine: p.maker === actor.userId })),
      topups: topups.map((t) => ({ ...t, business: names.get(t.tenantId) ?? "A deleted business" })),
    };
  });
}
