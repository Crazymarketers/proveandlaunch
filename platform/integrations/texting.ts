/**
 * Business texting (Rulebook 3): only after the business's carrier registration (A2P 10DLC) is approved and the number
 * is on its campaign; every message carries the opt-out line; a STOP reply puts the person on the shared opt-out list at
 * once (the carrier also blocks further texts from that business's profile). The message text is stored encrypted with
 * the business's key; events carry only ids and fingerprints.
 */
import "server-only";
import { z } from "zod";
import type { Queryable } from "@/shared/db/client";
import { withSystem } from "@/shared/db/tenant";
import { audit } from "@/shared/security/audit";
import { publish } from "@/shared/events/outbox";
import { decryptForTenant, encryptForTenant } from "@/shared/security/crypto";
import { assertCan, type Actor } from "@/platform/identity";
import * as Ledger from "@/platform/billing";
import { hashSubject, maskPhone, recordOptOut } from "@/platform/privacy";
import { invoke } from "./call";
import { getAdapter, isSwitchedOn, listAdapters, resolve, type NormalizedWebhook } from "./catalog";
import { activeNumber, assignToCampaign, messagingProfileFor, priceOf, TelephonyRefused } from "./numbers";
import { asPlatform } from "./runtime";
import { RecipientBlocked } from "./adapters/telnyx";
import { callBlock } from "./telephony";

/** Real texts go out (Telnyx switched on), so the Do Not Call copy must be fresh; demo texts don't need it. */
const liveTexting = () => { const d = getAdapter("Telnyx"); return !!d && isSwitchedOn(d); };

/** Added to every business text (Rulebook 3). */
export const OPT_OUT_LINE = "Reply STOP to opt out.";
const STOP = /^\s*(stop|stopall|unsubscribe|cancel|end|quit|revoke|opt[\s-]?out)\s*[.!]?\s*$/i;
const START = /^\s*(start|unstop|yes)\s*[.!]?\s*$/i;
const HELP = /^\s*(help|info)\s*[.!?]?\s*$/i;
/**
 * Opt-outs in plain words. Since 11 April 2025 the FCC lets a person revoke consent "by any reasonable means", not only
 * with a keyword (docs/industry/sales/RULES.md), so a reply like "please stop texting me" is an opt-out too. The phrases
 * are deliberately specific (an unclear reply such as "not now" is not treated as one).
 */
const PLAIN_STOP = new RegExp([
  String.raw`\b(stop|quit|cease|no more)\s+(texting|messaging|contacting|calling|sending|texts|messages|calls)\b`,
  String.raw`\b(don'?t|do not|never|dont|pls don'?t|please don'?t)\s+(text|message|contact|call|sms|msg|email)\s+(me|us|this number)\b`,
  String.raw`\b(remove|delete)\s+(me|my number|this number)\b`,
  String.raw`\btake\s+(me|my number|this number)\s+off\b`,
  String.raw`\bunsubscribe\s+(me|this number)\b`,
  String.raw`\b(leave me alone|lose my number|opt me out)\b`,
].join("|"), "i");
/** Whether a text is a STOP, START or HELP keyword. A plain-words opt-out counts as STOP. */
export const keywordOf = (text: string): "stop" | "start" | "help" | null =>
  (STOP.test(text) || PLAIN_STOP.test(text) ? "stop" : START.test(text) ? "start" : HELP.test(text) ? "help" : null);

/** Carrier segments: 160 GSM characters (153 when split), or 70 (67) when the text needs Unicode. */
export function segmentsOf(body: string): number {
  const gsm = /^[\n\r -_a-zA-Z0-9@£$¥èéùìòÇØøÅåΔΦΓΛΩΠΨΣΘΞÆæßÉ!"#¤%&'()*+,./:;<=>?¡ÄÖÑÜ§¿äöñüà^{}\\[~\]|€]*$/.test(body);
  const [one, many] = gsm ? [160, 153] : [70, 67];
  const n = [...body].length;
  return n <= one ? 1 : Math.ceil(n / many);
}
/** Adds the opt-out line to a text unless it already says "reply STOP". */
export const withOptOutLine = (body: string) => (body.trim().toLowerCase().includes("reply stop") ? body.trim() : `${body.trim()}\n\n${OPT_OUT_LINE}`);

/** The business's texting registration and whether a number is ready. */
export type TextingStatus = { registration: "none" | "draft" | "submitted" | "pending" | "approved" | "rejected"; numberReady: boolean; note: string | null };
/** The business's texting status. */
export async function textingStatus(q: Queryable): Promise<TextingStatus> {
  const reg = (await q.query<{ status: TextingStatus["registration"]; note: string | null }>("select status, note from integrations.texting_registrations")).rows[0];
  const n = (await q.query<{ n: number }>("select count(*)::int n from integrations.phone_numbers where status = 'active' and texting = 'approved'")).rows[0].n;
  return { registration: reg?.status ?? "none", numberReady: n > 0, note: reg?.note ?? null };
}

/**
 * A text to a lead. The sales module has already checked the lead is the rep's and not on its do-not-contact list; the
 * same checks as a call run here too.
 */
export async function sendBusinessText(q: Queryable, p: { leadId: string; userId: string; to: string; body: string }): Promise<{ textId: string; segments: number; credits: number }> {
  const tenantId = (await q.query<{ t: string }>("select app.current_tenant() t")).rows[0].t;
  if (!/^\+1[2-9]\d{9}$/.test(p.to)) throw new TelephonyRefused("Only US numbers can be texted from here.");
  const body = withOptOutLine(p.body.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")).slice(0, 1200);
  if (body.length < OPT_OUT_LINE.length + 3) throw new TelephonyRefused("Write a message first.");
  // Texts are calls under the TCPA: the opt-out list, the national Do Not Call registry (FCC 23-107), the calling window
  // and the stricter states' 3-a-day limit all apply on the server, not only in the panel (docs/industry/sales/RULES.md).
  const block = await callBlock(q, p.to, { live: liveTexting() });
  if (block) throw new TelephonyRefused(block.message.replace(/be called from here/, "be texted from here"));
  const status = await textingStatus(q);
  if (status.registration !== "approved") throw new TelephonyRefused("Texting starts once your business’s carrier registration is approved. Your owner can check it in Company settings.");
  const number = (await q.query<{ id: string; e164: string }>("select id, e164 from integrations.phone_numbers where status = 'active' and texting = 'approved' order by created_at limit 1")).rows[0];
  if (!number) throw new TelephonyRefused("None of your business’s numbers is registered for texting yet.");
  const segments = segmentsOf(body);
  const credits = segments * (await priceOf(q, "sms"));
  // Not under the spend lock: it would be held through the provider's call (up to 20 seconds), stopping every other
  // charge and the SMS gateway for this business. Two at once can overspend by one text (finding S-433).
  if ((await Ledger.balance(q, tenantId)) < credits) throw new TelephonyRefused("Your business is out of credits. Ask your owner to top up.");
  const profile = await messagingProfileFor(q, tenantId);
  let r;
  try { r = await invoke(q, "calling", "sendBusinessText", [{ to: p.to, from: number.e164, body, messagingProfileId: profile }], { payload: { leadId: p.leadId } }); }
  catch (e) {
    if (e instanceof RecipientBlocked) {
      // They replied STOP to this business before: the carrier blocks it, and so do we, everywhere.
      await recordOptOut(q, { phone: p.to, note: "Replied STOP to a text" });
      throw new TelephonyRefused("This person replied STOP to your texts, so they can’t be texted again.");
    }
    throw e;
  }
  const charged = r.providerKey === "mock" ? 0 : credits;
  const row = (await q.query<{ id: string }>(`insert into integrations.texts(tenant_id, lead_id, user_id, provider_key, external_id, direction, number_id, peer_hash, peer_masked, body_ct, status, segments, credits)
    values ($1,$2,$3,$4,$5,'outbound',$6,$7,$8,'pending','sent',$9,$10) returning id`,
    [tenantId, p.leadId, p.userId, r.providerKey, r.value.messageId.slice(0, 200), number.id, hashSubject("phone", p.to), maskPhone(p.to), Math.min(r.value.segments || segments, 20), charged])).rows[0];
  await q.query("update integrations.texts set body_ct = $2 where id = $1", [row.id, encryptForTenant(body, tenantId, `${row.id}:text`)]);
  if (charged) await Ledger.addEntry(q, { tenantId, delta: -charged, reason: `Text, ${segments} part${segments === 1 ? "" : "s"} (${maskPhone(p.to)})`, kind: "usage", actorUserId: p.userId, op: "sms", units: segments });
  await publish(q, { type: "text.sent", payload: { textId: row.id, leadId: p.leadId } });
  return { textId: row.id, segments, credits: charged };
}

/** A text as the lead page shows it. */
export type TextView = { id: string; direction: "outbound" | "inbound"; body: string; status: string; keyword: string | null; at: Date };
/** A lead's texts, decrypted, newest first. */
export async function textsForLead(q: Queryable, leadId: string, limit = 50): Promise<TextView[]> {
  const r = await q.query<{ id: string; tenant_id: string; direction: "outbound" | "inbound"; body_ct: string; status: string; keyword: string | null; created_at: Date }>(
    "select id, tenant_id, direction, body_ct, status, keyword, created_at from integrations.texts where lead_id = $1 order by created_at desc limit $2", [leadId, limit]);
  return r.rows.map((t) => {
    let body = "";
    try { body = decryptForTenant(t.body_ct, t.tenant_id, `${t.id}:text`); } catch { body = ""; }
    return { id: t.id, direction: t.direction, body, status: t.status, keyword: t.keyword, at: t.created_at };
  });
}
/** The sales module found the lead an incoming text is from. */
export async function linkTextToLead(q: Queryable, textId: string, leadId: string): Promise<void> {
  await q.query("update integrations.texts set lead_id = $2 where id = $1 and lead_id is null", [textId, leadId]);
}

/**
 * An incoming text or a delivery report on the platform's account. Incoming texts are matched to the business that holds
 * the number they were sent to; STOP words add the sender to the shared opt-out list straight away.
 */
export async function onTextEvent(providerKey: string, e: NormalizedWebhook): Promise<"published" | "ignored" | "duplicate"> {
  if (e.kind === "text.finalized") {
    const t = await asPlatform(async (q) => (await q.query<{ tenant_id: string; id: string }>("select tenant_id, id from integrations.texts where provider_key = $1 and external_id = $2", [providerKey, e.externalId])).rows[0]);
    if (!t) return claimUnmatched(providerKey, e);
    return withSystem(t.tenant_id, async (q) => {
      if (!(await claim(q, providerKey, e, t.tenant_id, "published"))) return "duplicate";
      const st = /delivered/i.test(e.detail.status ?? "") ? "delivered" : /fail|undeliver|reject/i.test(e.detail.status ?? "") ? "failed" : null;
      if (st) await q.query("update integrations.texts set status = $2 where id = $1 and direction = 'outbound'", [t.id, st]);
      return "published";
    });
  }
  if (e.kind !== "text.received" || !e.detail.to || !e.detail.from) return claimUnmatched(providerKey, e);
  const owner = await asPlatform(async (q) => (await q.query<{ tenant_id: string; id: string }>(
    "select tenant_id, id from integrations.phone_numbers where e164 = $1 and status in ('active','suspended') limit 1", [e.detail.to])).rows[0]);
  if (!owner) {
    // Nobody holds the number, but a STOP is still honoured for everyone.
    if (keywordOf(e.detail.text ?? "") === "stop") await asPlatform((q) => recordOptOut(q, { phone: e.detail.from, note: "Replied STOP to a text" }));
    return claimUnmatched(providerKey, e);
  }
  return withSystem(owner.tenant_id, async (q) => {
    if (!(await claim(q, providerKey, e, owner.tenant_id, "published"))) return "duplicate";
    const keyword = keywordOf(e.detail.text ?? "");
    if (keyword === "stop") await recordOptOut(q, { phone: e.detail.from, note: "Replied STOP to a text" });
    const peerHash = hashSubject("phone", e.detail.from!);
    const row = (await q.query<{ id: string }>(`insert into integrations.texts(tenant_id, provider_key, external_id, direction, number_id, peer_hash, peer_masked, body_ct, keyword, status, segments)
      values ($1,$2,$3,'inbound',$4,$5,$6,'pending',$7,'received',$8) on conflict do nothing returning id`,
      [owner.tenant_id, providerKey, e.externalId.slice(0, 200), owner.id, peerHash, maskPhone(e.detail.from!), keyword, segmentsOf(e.detail.text ?? "")])).rows[0];
    if (!row) return "duplicate";
    await q.query("update integrations.texts set body_ct = $2 where id = $1", [row.id, encryptForTenant((e.detail.text ?? "").slice(0, 2000), owner.tenant_id, `${row.id}:text`)]);
    await publish(q, { type: "text.received", payload: { textId: row.id, leadId: null, keyword, peerHash } });
    return "published";
  });
}
const claim = async (q: Queryable, providerKey: string, e: NormalizedWebhook, tenantId: string | null, outcome: string) =>
  (await q.query<{ ok: boolean }>("select integrations.claim_webhook($1, $2, $3, $4, $5) ok", [providerKey, e.eventId, tenantId, e.kind, outcome])).rows[0].ok;
const claimUnmatched = (providerKey: string, e: NormalizedWebhook) => asPlatform(async (q) => ((await claim(q, providerKey, e, null, "ignored")) ? "ignored" as const : "duplicate" as const));

// ---------- Carrier registration (A2P 10DLC) ----------

/** 10DLC campaign use cases. */
export const USE_CASES = { LOW_VOLUME: "Low volume mixed", CUSTOMER_CARE: "Customer care", MARKETING: "Marketing", MIXED: "Mixed" } as const;
/** 10DLC business verticals. */
export const VERTICALS = ["PROFESSIONAL", "REAL_ESTATE", "HEALTHCARE", "HUMAN_RESOURCES", "ENERGY", "ENTERTAINMENT", "RETAIL", "TRANSPORTATION", "AGRICULTURE",
  "INSURANCE", "POSTAL", "EDUCATION", "HOSPITALITY", "FINANCIAL", "POLITICAL", "GAMBLING", "LEGAL", "CONSTRUCTION", "NGO", "MANUFACTURING", "GOVERNMENT", "TECHNOLOGY", "COMMUNICATION"] as const;
/** The registration costs we pass on, shown to staff before they submit (Telnyx price list, read 2026-12-04). */
export const REGISTRATION_COST_USD = { brand: 4.5, vetting: 41.5, campaignSetup: 15, campaignMonthly: 10, tMobileOnce: 50 } as const;

const line = (min: number, max: number) => z.string().trim().min(min).max(max).refine((s) => !/[<>\u0000-\u001f]/.test(s), "Plain text only");
/** Validates the texting registration form. */
export const RegistrationInput = z.object({
  legalName: line(2, 120), displayName: line(2, 60), ein: z.string().trim().regex(/^\d{2}-?\d{7}$/, "A US tax number (EIN) is 9 digits"),
  entityType: z.enum(["PRIVATE_PROFIT", "PUBLIC_PROFIT", "NON_PROFIT"]), vertical: z.enum(VERTICALS),
  website: z.string().trim().url().max(200).refine((u) => u.startsWith("https://"), "Use the https:// address"), email: z.string().trim().email().max(200),
  phone: z.string().trim().regex(/^\+1[2-9]\d{9}$/, "A US phone number like +15125550142"), street: line(3, 120), city: line(2, 60),
  state: z.string().trim().regex(/^[A-Z]{2}$/, "Two-letter state"), postalCode: z.string().trim().regex(/^\d{5}(-\d{4})?$/, "A US ZIP code"),
  useCase: z.enum(Object.keys(USE_CASES) as [keyof typeof USE_CASES, ...(keyof typeof USE_CASES)[]]),
  description: line(40, 1000), messageFlow: line(40, 1000), sample1: line(20, 300), sample2: line(20, 300),
});
/** Validated registration details. */
export type RegistrationDetails = z.infer<typeof RegistrationInput>;
/** What may be shown about a registration (tax number masked). */
export type RegistrationSummary = { legalName: string; displayName: string; useCase: string; einMasked: string; vertical: string };
/** The business's registration and its state. */
export type Registration = { status: TextingStatus["registration"]; summary: RegistrationSummary | null; note: string | null; updatedAt: Date | null; submittedAt: Date | null;
  details: Omit<RegistrationDetails, "ein"> | null };

/** The business's registration as its owner sees it: the details back (except the tax number, shown masked). */
export async function registrationFor(q: Queryable): Promise<Registration> {
  const r = (await q.query<{ tenant_id: string; status: Registration["status"]; summary: RegistrationSummary; note: string | null; updated_at: Date; submitted_at: Date | null; details_ct: string }>(
    "select tenant_id, status, summary, note, updated_at, submitted_at, details_ct from integrations.texting_registrations")).rows[0];
  if (!r) return { status: "none", summary: null, note: null, updatedAt: null, submittedAt: null, details: null };
  let details: Registration["details"] = null;
  try { const all: Partial<RegistrationDetails> = JSON.parse(decryptForTenant(r.details_ct, r.tenant_id, "texting-registration")); delete all.ein; details = all as Omit<RegistrationDetails, "ein">; } catch { details = null; }
  return { status: r.status, summary: r.summary, note: r.note, updatedAt: r.updated_at, submittedAt: r.submitted_at, details };
}

/** Owner: fills in or corrects the business details. Stored encrypted; staff submit it to the carriers. Audited. */
export async function saveRegistration(q: Queryable, actor: Actor, input: unknown): Promise<Registration> {
  // Owner only, and only when the business has the SMS add-on switched on.
  assertCan(actor, "texting.manage", { tenantId: actor.tenantId });
  const d = RegistrationInput.parse(input);
  const cur = (await q.query<{ status: string }>("select status from integrations.texting_registrations")).rows[0];
  if (cur && ["submitted", "pending", "approved"].includes(cur.status)) throw new TelephonyRefused("This registration is with the carriers already. Ask platform support to change it.");
  const summary: RegistrationSummary = { legalName: d.legalName, displayName: d.displayName, useCase: USE_CASES[d.useCase], einMasked: `••-•••${d.ein.replace(/\D/g, "").slice(-4)}`, vertical: d.vertical };
  await q.query(`insert into integrations.texting_registrations(tenant_id, status, details_ct, summary, updated_by, updated_at) values ($1,'draft',$2,$3,$4,now())
    on conflict (tenant_id) do update set status = 'draft', details_ct = excluded.details_ct, summary = excluded.summary, updated_by = excluded.updated_by, updated_at = now(), note = null`,
    [actor.tenantId, encryptForTenant(JSON.stringify(d), actor.tenantId!, "texting-registration"), summary, actor.userId]);
  await audit(q, { action: "texting.registration_saved", targetType: "business", targetId: actor.tenantId!, metadata: { useCase: d.useCase } });
  await publish(q, { type: "texting.registration_changed", payload: { status: "draft" } });
  return registrationFor(q);
}

/** A registration as the super admin sees it. */
export type RegistrationRow = { tenantId: string; status: string; summary: RegistrationSummary; note: string | null; updatedAt: Date; submittedAt: Date | null; campaignStatus: string | null };
/** Super admin: every business's registration (summaries only, never the tax number). */
export async function listRegistrations(q: Queryable, actor: Actor): Promise<RegistrationRow[]> {
  assertCan(actor, "integrations.manage");
  return (await q.query<{ tenant_id: string; status: string; summary: RegistrationSummary; note: string | null; updated_at: Date; submitted_at: Date | null; campaign_status: string | null }>(
    "select tenant_id, status, summary, note, updated_at, submitted_at, campaign_status from integrations.texting_registrations order by updated_at desc limit 500")).rows
    .map((r) => ({ tenantId: r.tenant_id, status: r.status, summary: r.summary, note: r.note, updatedAt: r.updated_at, submittedAt: r.submitted_at, campaignStatus: r.campaign_status }));
}

/**
 * Super admin: submits a business's registration to the carriers. This costs money on the platform's account (brand,
 * vetting and campaign fees), so the console shows the cost and asks for the business's name to be typed. Audited.
 */
export async function submitRegistration(q: Queryable, actor: Actor, tenantId: string): Promise<void> {
  assertCan(actor, "integrations.manage");
  await withSystem(tenantId, async (tq) => {
    const r = (await tq.query<{ status: string; details_ct: string; charged_credits: number | null }>("select status, details_ct, charged_credits from integrations.texting_registrations where tenant_id = $1 for update", [tenantId])).rows[0];
    if (!r) throw new TelephonyRefused("This business hasn’t filled in its registration yet");
    if (r.status !== "draft" && r.status !== "rejected") throw new TelephonyRefused("This registration has been submitted already");
    const d = JSON.parse(decryptForTenant(r.details_ct, tenantId, "texting-registration")) as RegistrationDetails;
    // The carriers bill us about $61 per registration (pricing review 2026-12-05), so it is charged once, up front.
    // Checked before anything is sent: a business that can't pay doesn't start a registration we'd pay for.
    const price = await priceOf(tq, "text_registration");
    if (r.charged_credits == null && liveCalling() && (await Ledger.balance(tq, tenantId)) < price)
      throw new TelephonyRefused(`Text registration costs ${price} credits and this business doesn’t have enough. Ask the owner to top up first.`);
    const brand = await invoke(tq, "calling", "registerBrand", [{ legalName: d.legalName, displayName: d.displayName, ein: d.ein.replace(/\D/g, ""), entityType: d.entityType,
      vertical: d.vertical, website: d.website, email: d.email, phone: d.phone, street: d.street, city: d.city, state: d.state, postalCode: d.postalCode, country: "US" }], { payload: { step: "10dlc_brand" } });
    const campaign = await invoke(tq, "calling", "registerCampaign", [{ brandId: brand.value.brandId, useCase: d.useCase, description: d.description, messageFlow: d.messageFlow,
      sampleMessages: [withOptOutLine(d.sample1), withOptOutLine(d.sample2)], optOutMessage: `${d.displayName}: you’re unsubscribed and won’t get more texts.`,
      helpMessage: `${d.displayName}: for help email ${d.email}. ${OPT_OUT_LINE}` }], { only: brand.providerKey, payload: { step: "10dlc_campaign" } });
    await tq.query(`update integrations.texting_registrations set status = 'pending', brand_id = $2, campaign_id = $3, submitted_by = $4, submitted_at = now(), note = null where tenant_id = $1`,
      [tenantId, brand.value.brandId, campaign.value.campaignId, actor.userId]);
    // Charged once: resubmitting after the carriers turned it down is not charged again. Demo registrations cost nothing.
    if (r.charged_credits == null && brand.providerKey !== "mock" && price > 0) {
      await Ledger.addEntry(tq, { tenantId, delta: -price, reason: "Text registration with the carriers", kind: "usage", actorUserId: actor.userId, op: "text_registration", units: 1 });
      await tq.query("update integrations.texting_registrations set charged_credits = $2 where tenant_id = $1", [tenantId, price]);
    }
    await tq.query("update integrations.phone_numbers set texting = 'pending' where status = 'active' and texting = 'unregistered'");
    await publish(tq, { type: "texting.registration_changed", payload: { status: "pending" } });
  });
  await audit(q, { action: "texting.registration_submitted", targetType: "business", targetId: tenantId, tenantId });
}

/** Scheduled: asks the carriers about each pending registration; on approval puts the business's numbers on the campaign. */
export async function checkRegistrations(max = 50): Promise<{ approved: number; rejected: number }> {
  const pending = await asPlatform(async (q) => (await q.query<{ tenant_id: string }>(
    "select tenant_id from integrations.texting_registrations where status = 'pending' and (checked_at is null or checked_at < now() - interval '30 minutes') limit $1", [max])).rows);
  let approved = 0, rejected = 0;
  for (const p of pending) {
    await withSystem(p.tenant_id, async (q) => {
      const r = (await q.query<{ campaign_id: string }>("select campaign_id from integrations.texting_registrations where status = 'pending' for update")).rows[0];
      if (!r?.campaign_id) return;
      const s = await invoke(q, "calling", "campaignStatus", [r.campaign_id], { payload: { step: "10dlc_status" } });
      await q.query("update integrations.texting_registrations set checked_at = now(), campaign_status = $1", [s.value.raw]);
      if (s.value.status === "approved") {
        // The monthly campaign fee starts now, for registrations that were charged (live ones); see chargeDueRegistrations.
        await q.query("update integrations.texting_registrations set status = 'approved', next_charge_at = case when coalesce(charged_credits, 0) > 0 then now() else null end");
        for (const n of (await q.query<{ id: string; e164: string }>("select id, e164 from integrations.phone_numbers where status = 'active' and texting <> 'approved'")).rows)
          await assignToCampaign(q, n.id, n.e164, r.campaign_id);
        await publish(q, { type: "texting.registration_changed", payload: { status: "approved" } });
        approved++;
      } else if (s.value.status === "rejected") {
        await q.query("update integrations.texting_registrations set status = 'rejected', note = $1", [`The carriers turned this down${s.value.reason ? `: ${s.value.reason}` : ""}. Correct the details and staff will resubmit.`.slice(0, 500)]);
        await q.query("update integrations.phone_numbers set texting = 'unregistered' where texting = 'pending'");
        await publish(q, { type: "texting.registration_changed", payload: { status: "rejected" } });
        rejected++;
      }
    });
  }
  return { approved, rejected };
}

export { activeNumber };

/** True when a real (not demo) calling provider is switched on, so carrier registrations cost us money. */
function liveCalling(): boolean {
  return listAdapters().some((d) => d.key !== "mock" && !!d.ports.calling && !!resolve("calling", d.key));
}

/**
 * Scheduled: the carriers' monthly campaign fee (about $10) for each approved, charged registration, in credits
 * (text_registration_monthly). Like a phone number: when the business can't pay, texting is paused (numbers go back to
 * "pending") and the charge is retried hourly; once paid, texting resumes.
 */
export async function chargeDueRegistrations(max = 200): Promise<{ charged: number; paused: number }> {
  const due = await asPlatform(async (q) => (await q.query<{ tenant_id: string }>(
    "select tenant_id from integrations.texting_registrations where status = 'approved' and next_charge_at <= now() order by next_charge_at limit $1", [max])).rows);
  let charged = 0, paused = 0;
  for (const d of due) {
    const r = await withSystem(d.tenant_id, async (q) => {
      const row = (await q.query<{ next_charge_at: Date }>("select next_charge_at from integrations.texting_registrations where status = 'approved' and next_charge_at <= now() for update")).rows[0];
      if (!row) return null;
      const price = await priceOf(q, "text_registration_monthly");
      if ((await Ledger.spendableBalance(q, d.tenant_id)) >= price) {
        if (price) await Ledger.addEntry(q, { tenantId: d.tenant_id, delta: -price, reason: "Text registration: monthly carrier fee", kind: "usage", actorUserId: null, op: "text_registration_monthly", units: 1 });
        await q.query(`update integrations.texting_registrations set monthly_credits = $1,
          next_charge_at = greatest(next_charge_at, now() - interval '1 month') + interval '1 month'`, [price]);
        await q.query("update integrations.phone_numbers set texting = 'approved' where status = 'active' and texting = 'pending'");
        return "charged";
      }
      await q.query("update integrations.texting_registrations set next_charge_at = now() + interval '1 hour'");
      const moved = await q.query("update integrations.phone_numbers set texting = 'pending' where status = 'active' and texting = 'approved'");
      if (moved.rowCount) await publish(q, { type: "texting.registration_changed", payload: { status: "paused" } });
      return "paused";
    });
    if (r === "charged") charged++;
    if (r === "paused") paused++;
  }
  return { charged, paused };
}
