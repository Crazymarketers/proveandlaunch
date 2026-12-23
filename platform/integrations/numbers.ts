/**
 * Business phone numbers on the platform's voice account. The owner searches and buys them from Company settings; each
 * costs credits every month, charged from the business's ledger (the first month on purchase). A number whose month
 * can't be paid is suspended (no calls or texts) and retried every hour until the owner tops up or releases it. Each business
 * also gets one messaging profile (carriers apply STOP per profile) and each rep a browser phone login.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";
import { withSystem } from "@/shared/db/tenant";
import { audit } from "@/shared/security/audit";
import { publish } from "@/shared/events/outbox";
import { assertCan, type Actor } from "@/platform/identity";
import * as Ledger from "@/platform/billing";
import { invoke } from "./call";
import { asPlatform } from "./runtime";
// The price book leaf imports no other module, so a static import can't close a loop (it used to come from the console).
import { priceBook } from "@/platform/admin";

/** A telephony action that was refused for a reason the person can fix. The message is safe to show. */
export class TelephonyRefused extends Error { constructor(msg: string) { super(msg); this.name = "TelephonyRefused"; } }
const refuse = (msg: string): never => { throw new TelephonyRefused(msg); };

/** Credits per operation from the price book, with the published defaults if the console hasn't set one. */
// Used only when the price book has no entry for the operation (pricing review 2026-12-05 figures).
export const DEFAULT_PRICES = { number: 30, minute: 3, sms: 2, text_registration: 850, text_registration_monthly: 140 } as const;
/** The credit price of a phone number operation, from the price book (or the default). */
export async function priceOf(q: Queryable, key: keyof typeof DEFAULT_PRICES): Promise<number> {
  const v = (await priceBook(q)).ops.find((o) => o.key === key)?.credits;
  return Math.max(0, Math.ceil(v ?? DEFAULT_PRICES[key]));
}

/** A phone number the business rents. */
export type PhoneNumber = { id: string; e164: string; locality: string; status: "ordering" | "active" | "suspended" | "released" | "failed";
  texting: "unregistered" | "pending" | "approved" | "failed"; monthlyCredits: number; nextChargeAt: Date | null; createdAt: Date;
  /** The demo number (no phone service switched on): calls on it are simulated and nothing is dialled. */
  demo: boolean };
type Row = { id: string; e164: string; locality: string; status: PhoneNumber["status"]; texting: PhoneNumber["texting"]; monthly_credits: number; next_charge_at: Date | null; created_at: Date; provider_key?: string };
const toNumber = (r: Row): PhoneNumber => ({ id: r.id, e164: r.e164, locality: r.locality, status: r.status, texting: r.texting, monthlyCredits: r.monthly_credits, nextChargeAt: r.next_charge_at, createdAt: r.created_at, demo: r.provider_key === "mock" });

/** The business's numbers that aren't released or failed. */
export async function listNumbers(q: Queryable): Promise<PhoneNumber[]> {
  return (await q.query<Row>("select * from integrations.phone_numbers where status not in ('released','failed') order by created_at")).rows.map(toNumber);
}
/** An active number (a given one, or the oldest). */
export async function activeNumber(q: Queryable, numberId?: string | null): Promise<PhoneNumber | null> {
  const r = (await q.query<Row>("select * from integrations.phone_numbers where status = 'active' and ($1::uuid is null or id = $1) order by created_at limit 1", [numberId ?? null])).rows[0];
  return r ? toNumber(r) : null;
}

/** Whether calls are recorded and whether texting has a messaging profile. */
export type TelephonySettings = { recordCalls: boolean; messagingProfile: boolean };
/** The business's calling settings. */
export async function telephonySettings(q: Queryable): Promise<TelephonySettings> {
  const r = (await q.query<{ record_calls: boolean; messaging_profile_id: string | null }>("select record_calls, messaging_profile_id from integrations.telephony_accounts")).rows[0];
  return { recordCalls: r?.record_calls ?? true, messagingProfile: !!r?.messaging_profile_id };
}

/** Owner: record calls or not. Recorded calls always open with the consent message. Audited. */
export async function setRecordCalls(q: Queryable, actor: Actor, on: boolean): Promise<void> {
  assertCan(actor, "business.settings", { tenantId: actor.tenantId });
  await q.query(`insert into integrations.telephony_accounts(tenant_id, provider_key, record_calls, updated_by) values ($1, 'mock', $2, $3)
    on conflict (tenant_id) do update set record_calls = excluded.record_calls, updated_by = excluded.updated_by`, [actor.tenantId, on, actor.userId]);
  await audit(q, { action: on ? "calling.recording_on" : "calling.recording_off", targetType: "business", targetId: actor.tenantId! });
}

/** The business's messaging profile on the voice account, created on first use. */
async function messagingProfile(q: Queryable, tenantId: string): Promise<string | null> {
  const row = (await q.query<{ messaging_profile_id: string | null }>("select messaging_profile_id from integrations.telephony_accounts where tenant_id = $1", [tenantId])).rows[0];
  if (row?.messaging_profile_id) return row.messaging_profile_id;
  const r = await invoke(q, "calling", "createMessagingProfile", [`pl-${tenantId.slice(0, 8)}`], { payload: { step: "messaging_profile" } });
  await q.query(`insert into integrations.telephony_accounts(tenant_id, provider_key, messaging_profile_id) values ($1, $2, $3)
    on conflict (tenant_id) do update set messaging_profile_id = excluded.messaging_profile_id, provider_key = excluded.provider_key`, [tenantId, r.providerKey, r.value.profileId]);
  return r.value.profileId;
}
/** The business's messaging profile id, if it has one. */
export async function messagingProfileFor(q: Queryable, tenantId: string) { return messagingProfile(q, tenantId); }

/** A number available to buy, with its monthly price in credits. */
export type NumberChoice = { e164: string; locality: string; region: string; texting: boolean; credits: number };

/** Owner: numbers available to buy near an area code, with the monthly price in credits. Nothing is bought. */
export async function searchNumbers(q: Queryable, actor: Actor, p: { areaCode: string }): Promise<NumberChoice[]> {
  assertCan(actor, "business.settings", { tenantId: actor.tenantId });
  if (!/^[2-9]\d{2}$/.test(p.areaCode)) refuse("Enter a three-digit US area code");
  const credits = await priceOf(q, "number");
  const r = await invoke(q, "calling", "searchNumbers", [{ areaCode: p.areaCode, limit: 10 }], { payload: { areaCode: p.areaCode } });
  return r.value.filter((n) => n.texting).map((n) => ({ e164: n.e164, locality: n.locality, region: n.region, texting: n.texting, credits }));
}

const MAX_NUMBERS = 10;

/**
 * Owner: buys a number. `credits` is the monthly price the owner was shown and confirmed; if the price changed since, it
 * refuses so they can confirm again. The first month is charged at once. Audited; the number joins the business's
 * carrier texting registration if that is already approved.
 */
export async function buyNumber(q: Queryable, actor: Actor, p: { e164: string; credits: number }): Promise<PhoneNumber> {
  assertCan(actor, "business.settings", { tenantId: actor.tenantId });
  const tenantId = actor.tenantId!;
  if (!/^\+1[2-9]\d{9}$/.test(p.e164)) refuse("That isn’t a US phone number");
  const price = await priceOf(q, "number");
  if (p.credits !== price) refuse(`The monthly price is now ${price} credits. Check it and confirm again.`);
  const held = (await q.query<{ n: number }>("select count(*)::int n from integrations.phone_numbers where status in ('ordering','active','suspended')")).rows[0].n;
  if (held >= MAX_NUMBERS) refuse(`A business can hold up to ${MAX_NUMBERS} numbers. Release one first.`);
  // Not under the spend lock, which would be held through the provider's calls (finding S-438).
  if ((await Ledger.balance(q, tenantId)) < price) refuse("Your business doesn’t have enough credits for the first month. Top up first.");
  const profile = await messagingProfile(q, tenantId);
  const r = await invoke(q, "calling", "orderNumber", [{ e164: p.e164, messagingProfileId: profile }], { payload: { step: "order_number" } });
  if (r.value.status === "failure") refuse("That number was taken a moment ago. Pick another.");
  const reg = (await q.query<{ status: string; campaign_id: string | null }>("select status, campaign_id from integrations.texting_registrations")).rows[0];
  const row = (await q.query<Row>(`insert into integrations.phone_numbers(tenant_id, provider_key, external_id, e164, locality, status, texting, monthly_credits, next_charge_at, ordered_by)
    values ($1,$2,$3,$4,'',$5,'unregistered',$6, now() + interval '1 month', $7) returning *`,
    [tenantId, r.providerKey, r.value.orderId.slice(0, 200), p.e164, r.value.status === "success" ? "active" : "ordering", price, actor.userId])).rows[0];
  if (price) await Ledger.addEntry(q, { tenantId, delta: -price, reason: `Phone number ${p.e164.slice(-4).padStart(8, "•")}: first month`, kind: "usage", actorUserId: actor.userId, op: "number", units: 1 });
  if (reg?.status === "approved" && reg.campaign_id) await assignToCampaign(q, row.id, p.e164, reg.campaign_id);
  await publish(q, { type: "phone_number.provisioned", payload: { numberId: row.id, credits: price } });
  await audit(q, { action: "phone_number.bought", targetType: "phone_number", targetId: row.id, metadata: { last4: p.e164.slice(-4), credits: price } });
  return toNumber((await q.query<Row>("select * from integrations.phone_numbers where id = $1", [row.id])).rows[0]);
}

/** Puts a number on the business's approved texting campaign. Texting stays off for it until this works. */
export async function assignToCampaign(q: Queryable, numberId: string, e164: string, campaignId: string): Promise<boolean> {
  try {
    await invoke(q, "calling", "assignNumberToCampaign", [e164, campaignId], { payload: { step: "assign_campaign" } });
    await q.query("update integrations.phone_numbers set texting = 'approved' where id = $1", [numberId]);
    return true;
  } catch {
    await q.query("update integrations.phone_numbers set texting = 'failed' where id = $1", [numberId]);
    return false;
  }
}

/** Owner: gives a number back. It can't be recovered afterwards, so the owner types its last four digits. Audited. */
export async function releaseNumber(q: Queryable, actor: Actor, p: { numberId: string; typed: string }): Promise<void> {
  assertCan(actor, "business.settings", { tenantId: actor.tenantId });
  const n = (await q.query<Row & { provider_key: string }>("select * from integrations.phone_numbers where id = $1 and status in ('ordering','active','suspended')", [p.numberId])).rows[0];
  if (!n) refuse("That number isn’t held by your business");
  if (p.typed.replace(/\D/g, "") !== n.e164.slice(-4)) refuse("Type the number’s last four digits to release it");
  const r = await invoke(q, "calling", "releaseNumber", [n.e164], { only: n.provider_key, payload: { step: "release_number" } });
  // Never mark a real number released when only the demo phone answered: the account would keep paying for it.
  if (n.provider_key !== "mock" && r.providerKey === "mock") refuse("Calling is switched off right now, so the number can’t be released. Try again later.");
  await q.query("update integrations.phone_numbers set status = 'released', released_at = now(), next_charge_at = null where id = $1", [n.id]);
  await publish(q, { type: "phone_number.released", payload: { numberId: n.id } });
  await audit(q, { action: "phone_number.released", targetType: "phone_number", targetId: n.id, metadata: { last4: n.e164.slice(-4) } });
}

/**
 * Scheduled: charges each number whose month is due. Paid → active for another month. Not enough credits → suspended
 * (calls and texts from it stop) and retried every hour.
 */
export async function chargeDueNumbers(max = 200): Promise<{ charged: number; suspended: number }> {
  const due = await asPlatform(async (q) => (await q.query<{ id: string; tenant_id: string }>(
    "select id, tenant_id from integrations.phone_numbers where status in ('active','suspended') and next_charge_at <= now() order by next_charge_at limit $1", [max])).rows);
  let charged = 0, suspended = 0;
  for (const d of due) {
    const r = await withSystem(d.tenant_id, async (q) => {
      const n = (await q.query<Row>("select * from integrations.phone_numbers where id = $1 and status in ('active','suspended') and next_charge_at <= now() for update", [d.id])).rows[0];
      if (!n) return null;
      const price = await priceOf(q, "number");
      if ((await Ledger.spendableBalance(q, d.tenant_id)) >= price) {
        if (price) await Ledger.addEntry(q, { tenantId: d.tenant_id, delta: -price, reason: `Phone number ${n.e164.slice(-4).padStart(8, "•")}: monthly`, kind: "usage", actorUserId: null, op: "number", units: 1 });
        await q.query("update integrations.phone_numbers set status = 'active', monthly_credits = $2, next_charge_at = greatest(next_charge_at, now() - interval '1 month') + interval '1 month' where id = $1", [n.id, price]);
        return "charged";
      }
      await q.query("update integrations.phone_numbers set status = 'suspended', next_charge_at = now() + interval '1 hour' where id = $1", [n.id]);
      if (n.status !== "suspended") await publish(q, { type: "phone_number.suspended", payload: { numberId: n.id, reason: "credits" } });
      return "suspended";
    });
    if (r === "charged") charged++;
    if (r === "suspended") suspended++;
  }
  return { charged, suspended };
}

/** Scheduled: numbers still being ordered become active once the order went through (orders usually finish in seconds). */
export async function settleOrders(): Promise<void> {
  await asPlatform((q) => q.query("update integrations.phone_numbers set status = 'active' where status = 'ordering' and created_at < now() - interval '2 minutes'"));
}

/** The rep's browser phone: a login on the voice account (created once) and a short-lived token for it. */
export async function agentLogin(q: Queryable, userId: string): Promise<{ token: string; sipUsername: string; demo: boolean }> {
  const tenantId = (await q.query<{ t: string }>("select app.current_tenant() t")).rows[0].t;
  let cred = (await q.query<{ credential_id: string; sip_username: string; provider_key: string }>(
    "select credential_id, sip_username, provider_key from integrations.agent_credentials where user_id = $1 order by created_at desc limit 1", [userId])).rows[0];
  if (!cred) {
    const r = await invoke(q, "calling", "createAgent", [`pl-${tenantId.slice(0, 8)}-${userId.slice(0, 8)}`], { payload: { step: "agent" } });
    await q.query(`insert into integrations.agent_credentials(tenant_id, user_id, provider_key, credential_id, sip_username) values ($1,$2,$3,$4,$5)
      on conflict (tenant_id, user_id, provider_key) do update set credential_id = excluded.credential_id, sip_username = excluded.sip_username`,
      [tenantId, userId, r.providerKey, r.value.credentialId, r.value.sipUsername]);
    cred = { credential_id: r.value.credentialId, sip_username: r.value.sipUsername, provider_key: r.providerKey };
  }
  if (cred.provider_key === "mock") return { token: "", sipUsername: cred.sip_username, demo: true };
  const t = await invoke(q, "calling", "agentToken", [cred.credential_id], { only: cred.provider_key, payload: { step: "agent_token" } });
  return { token: t.value.token, sipUsername: cred.sip_username, demo: t.providerKey === "mock" };
}
