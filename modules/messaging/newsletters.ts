/**
 * Email newsletters (BetaSMS spec phase 5b, migration 0102): "email templates, newsletters with open rate".
 *
 * A business asks for a From address (with its postal address); the super admin approves it once the domain is set up
 * with the email provider. Anyone who sends SMS writes a newsletter, adds addresses with consent confirmed (opted-out
 * people left out), sees the cost, and starts it: messaging.start_newsletter charges once, under the spend lock. The
 * scheduled job (runNewsletters) checks the opt-out list again, sends each email through the bulk email port with
 * its own token for the open pixel, tracked links and one-click unsubscribe, and the public link routes record opens,
 * clicks and unsubscribes (newsletterEvent). Platform email (Resend) is never used here (Marketing rule 6).
 *
 * Kept apart from index.ts because it has its own tables, job and public routes; voice.ts is its twin for calls.
 */
import "server-only";
import { z } from "zod";
import type { QueryResultRow } from "pg";
import type { Queryable } from "@/shared/db/client";
import type { Actor } from "@/modules/identity/permissions";
import { optedOutPeople, recordOptOut } from "@/modules/privacy";
import { EmailRefused, EmailUnavailable, emailOn, sendBulkEmail } from "@/modules/integrations";
import { hashToken, newsletterToken } from "@/shared/security/crypto";
import { SYSTEM_USER_ID, withPlatform, withSystem } from "@/shared/db/tenant";
import { audit, countMine } from "@/shared/security/audit";
import { appUrl } from "@/shared/config";
import { balance } from "@/modules/billing/ledger";
import { assertWritable, ReadOnlyAccount } from "@/modules/billing/standing";
import { asBusiness, asPlatform } from "./access";
import { allowanceRefusal } from "./allowances";
import { featureRefusal } from "./features";
import { NEWSLETTER_MAX_LINKS, newsletterLinks, renderNewsletter } from "./newsletter-render";
import { checkDomain, type DomainCheck } from "@/shared/net/domain-check";
import { addNotice } from "./notices";
import type { Meta, Result } from "./index";

const fail = (error: string, field?: string): { ok: false; error: string; field?: string } => ({ ok: false, error, ...(field ? { field } : {}) });
const meta4 = (m: Meta) => ({ ip: m.ip.slice(0, 100), userAgent: m.userAgent.slice(0, 400) });
const UCR = 1_000_000;

/** Most addresses in one newsletter. */
export const NEWSLETTER_MAX_ADDRESSES = 50_000;
/** Drafts a business may hold at once, and new newsletters a person may make in an hour. */
export const NEWSLETTER_DRAFTS_MAX = 20;
const NEWSLETTERS_PER_HOUR = 30;
/** From addresses a business may ask for in all. */
export const EMAIL_SENDERS_MAX = 10;
/** Emails the job sends per run (every minute), shared in turns across newsletters. */
const EMAILS_PER_RUN = 200;

const EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/;
/** An email address cleaned for sending: trimmed, lower case, a plain address; null when it isn't one. */
export function cleanEmail(raw: string): string | null {
  const e = raw.trim().replace(/^<|>$/g, "").toLowerCase();
  return e.length <= 254 && EMAIL_RE.test(e) && !e.includes("..") ? e : null;
}

// ---------- From addresses ----------

/** A From address and where it stands. */
export type EmailSender = { id: string; fromName: string; fromEmail: string; replyTo: string | null; postalAddress: string; status: "pending" | "approved" | "refused"; note: string | null; createdAt: Date };
const senderRow = (r: QueryResultRow): EmailSender => ({ id: r.id, fromName: r.from_name, fromEmail: r.from_email, replyTo: r.reply_to, postalAddress: r.postal_address, status: r.status, note: r.note, createdAt: r.created_at });
const SENDER_COLS = "id::text, from_name, from_email, reply_to, postal_address, status, note, created_at";

/** The business's From addresses (sms.send: needed to pick one). */
export function myEmailSenders(actor: Actor): Promise<EmailSender[]> {
  return asBusiness(actor, "sms.send", async (q, tenantId) => (await q.query(`select ${SENDER_COLS} from messaging.email_senders where tenant_id = $1 order by created_at desc`, [tenantId])).rows.map(senderRow));
}

const SenderIn = z.object({
  fromName: z.string().trim().min(1, "Give the name people see.").max(60).regex(/^[^<>",@\r\n]+$/, "Use letters, numbers and spaces in the name, without < > \" , or @."),
  fromEmail: z.string().trim().max(254),
  replyTo: z.string().trim().max(254).optional(),
  postalAddress: z.string().trim().min(10, "Give your business’s postal address: the law needs it on every marketing email.").max(200),
}).strict();

/** Asks for a From address (sms.manage, like sender names): the super admin approves it. Audited. */
export function askEmailSender(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ id: string }>> {
  const p = SenderIn.safeParse(input);
  if (!p.success) return Promise.resolve(fail(p.error.issues[0].message, String(p.error.issues[0].path[0] ?? "")));
  const from = cleanEmail(p.data.fromEmail);
  if (!from) return Promise.resolve(fail("Use a plain email address, like news@yourbusiness.com.", "fromEmail"));
  const reply = p.data.replyTo ? cleanEmail(p.data.replyTo) : null;
  if (p.data.replyTo && !reply) return Promise.resolve(fail("Use a plain email address for replies, or leave it empty.", "replyTo"));
  return asBusiness(actor, "sms.manage", async (q, tenantId) => {
    const n = Number((await q.query<{ n: string }>("select count(*)::text n from messaging.email_senders where tenant_id = $1", [tenantId])).rows[0].n);
    if (n >= EMAIL_SENDERS_MAX) return fail(`You have ${EMAIL_SENDERS_MAX} From addresses. Ask us under Support if you need another.`);
    const r = await q.query<{ id: string }>(`insert into messaging.email_senders(tenant_id, from_name, from_email, reply_to, postal_address, requested_by)
      values ($1,$2,$3,$4,$5,app.current_user_id()) on conflict (tenant_id, from_email) do nothing returning id::text`, [tenantId, p.data.fromName, from, reply, p.data.postalAddress]);
    if (!r.rows[0]) return fail("You’ve already asked for that address.", "fromEmail");
    await audit(q, { action: "sms.email_sender_asked", targetType: "email_sender", targetId: r.rows[0].id, ...meta4(meta), metadata: { domain: from.split("@")[1] } });
    return { ok: true, message: "Asked. We’ll check your domain is set up and approve it, usually within a working day.", data: { id: r.rows[0].id } };
  });
}

/** Every business's From addresses, waiting ones first (platform.sms.manage). */
export function consoleEmailSenders(actor: Actor): Promise<(EmailSender & { tenantId: string })[]> {
  return asPlatform(actor, async (q) => (await q.query(`select ${SENDER_COLS}, tenant_id::text from messaging.email_senders order by (status = 'pending') desc, created_at desc limit 500`)).rows
    .map((r) => ({ ...senderRow(r), tenantId: r.tenant_id })));
}

/**
 * Approves or refuses a From address (platform.sms.manage), with a note the business sees. Audited.
 *
 * Approval first reads the From domain's public DNS: without SPF and DMARC, Gmail, Yahoo and Outlook send bulk mail to
 * spam or refuse it (finding IND-017), so the address can't be approved until the business adds them. DKIM depends on
 * the email partner's selector, so the super admin checks it on the partner's dashboard (the console says so).
 * `dns` is for tests.
 */
export async function decideEmailSender(actor: Actor, meta: Meta, input: unknown, dns: (domain: string) => Promise<DomainCheck> = checkDomain): Promise<Result> {
  const p = z.object({ id: z.string().uuid(), approve: z.boolean(), note: z.string().trim().max(300).optional() }).strict().safeParse(input);
  if (!p.success) return fail("We couldn’t find that address.");
  let records: { spf: boolean; dmarc: boolean } | null = null;
  if (p.data.approve) {
    const from = await asPlatform(actor, async (q) => (await q.query<{ from_email: string }>("select from_email from messaging.email_senders where id = $1", [p.data.id])).rows[0]?.from_email);
    if (!from) return fail("We couldn’t find that address.");
    const domain = from.split("@")[1];
    const d = await dns(domain);
    if (d.error) return fail(d.error);
    const missing = [!d.spf && "SPF", !d.dmarc && "DMARC"].filter(Boolean);
    if (missing.length) return fail(`${domain} has no ${missing.join(" or ")} record yet. Mailbox providers send bulk email without them to spam, so ask the business to add ${missing.length > 1 ? "them" : "it"} before approving.`);
    records = { spf: true, dmarc: true };
  }
  return asPlatform(actor, async (q) => {
    const r = await q.query<{ tenant_id: string }>(`update messaging.email_senders set status = $2, note = $3, decided_by = app.current_user_id(), decided_at = now()
      where id = $1 returning tenant_id::text`, [p.data.id, p.data.approve ? "approved" : "refused", p.data.note || null]);
    if (!r.rows[0]) return fail("We couldn’t find that address.");
    await audit(q, { action: p.data.approve ? "sms.email_sender_approved" : "sms.email_sender_refused", targetType: "email_sender", targetId: p.data.id, ...meta4(meta), tenantId: r.rows[0].tenant_id,
      ...(records ? { metadata: records } : {}) });
    return { ok: true, message: p.data.approve ? "Approved. The business can send from it now." : "Refused. The business sees your note.", data: undefined };
  });
}

// ---------- Price ----------

/** The price per email a business pays, in micro-credits, or null when none is set (sms.send). */
export function myEmailPrice(actor: Actor): Promise<number | null> {
  return asBusiness(actor, "sms.send", async (q) => { const v = (await q.query<{ p: string | null }>("select messaging.my_email_price()::text p")).rows[0].p; return v === null ? null : Number(v); });
}

/** The price per email (platform.sms.manage). */
export function emailPrice(actor: Actor): Promise<number | null> {
  return asPlatform(actor, async (q) => { const v = (await q.query<{ p: string | null }>("select price_ucr_per_email::text p from messaging.email_settings where id = 1")).rows[0]?.p; return v == null ? null : Number(v); });
}

/** Sets the price per email (platform.sms.manage). Audited with old and new. New newsletters use it when they start. */
export function setEmailPrice(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  const p = z.object({ credits: z.coerce.number().positive("Use a price above 0.").max(100, "That’s over 100 credits an email. Check it.") }).strict().safeParse(input);
  if (!p.success) return Promise.resolve(fail(p.error.issues[0].message, "credits"));
  const ucr = Math.round(p.data.credits * UCR);
  return asPlatform(actor, async (q) => {
    const old = (await q.query<{ p: string | null }>("select price_ucr_per_email::text p from messaging.email_settings where id = 1")).rows[0]?.p ?? null;
    await q.query("update messaging.email_settings set price_ucr_per_email = $1, updated_by = app.current_user_id(), updated_at = now() where id = 1", [ucr]);
    await audit(q, { action: "sms.email_price_set", targetType: "email_settings", targetId: "1", ...meta4(meta), metadata: { from: old === null ? null : Number(old), to: ucr } });
    return { ok: true, message: "Price saved. Newsletters started from now use it.", data: undefined };
  });
}

// ---------- Newsletters ----------

/** How a newsletter's emails went. */
export type NewsletterCounts = { waiting: number; sending: number; sent: number; failed: number; opted_out: number; opened: number; clicked: number; unsubscribed: number };
/** A newsletter in a list. */
export type Newsletter = { id: string; name: string; subject: string; senderId: string; fromEmail: string; status: "draft" | "sending" | "done" | "stopped";
  recipients: number; chargedCredits: number; createdAt: Date; startedAt: Date | null; finishedAt: Date | null; counts: NewsletterCounts };
const ZERO: NewsletterCounts = { waiting: 0, sending: 0, sent: 0, failed: 0, opted_out: 0, opened: 0, clicked: 0, unsubscribed: 0 };

async function readNewsletters(q: Queryable, tenantId: string, id?: string): Promise<Newsletter[]> {
  const rows = (await q.query(`select k.id::text, k.name, k.subject, k.sender_id::text, s.from_email, k.status, k.recipients, k.charged_credits, k.created_at, k.started_at, k.finished_at,
      (select jsonb_build_object('waiting', count(*) filter (where v.status = 'waiting'), 'sending', count(*) filter (where v.status = 'sending'),
         'sent', count(*) filter (where v.status = 'sent'), 'failed', count(*) filter (where v.status = 'failed'), 'opted_out', count(*) filter (where v.status = 'opted_out'),
         'opened', count(*) filter (where v.opened_at is not null), 'clicked', count(*) filter (where v.clicked_at is not null), 'unsubscribed', count(*) filter (where v.unsubscribed_at is not null))
         from messaging.newsletter_recipients v where v.newsletter_id = k.id) counts
      from messaging.newsletters k join messaging.email_senders s on s.id = k.sender_id
     where k.tenant_id = $1 and ($2::uuid is null or k.id = $2) order by k.created_at desc limit 100`, [tenantId, id ?? null])).rows;
  return rows.map((r) => ({ id: r.id, name: r.name, subject: r.subject, senderId: r.sender_id, fromEmail: r.from_email, status: r.status, recipients: r.recipients, chargedCredits: r.charged_credits,
    createdAt: r.created_at, startedAt: r.started_at, finishedAt: r.finished_at, counts: { ...ZERO, ...Object.fromEntries(Object.entries(r.counts ?? {}).map(([k, v]) => [k, Number(v)])) } }));
}

/** The newsletters the person can see, newest first (sms.send). */
export function myNewsletters(actor: Actor): Promise<Newsletter[]> {
  return asBusiness(actor, "sms.send", (q, tenantId) => readNewsletters(q, tenantId));
}

/** One address in a newsletter's detail. Addresses belong to the business. */
export type NewsletterRow = { id: string; email: string; status: string; opened: boolean; clicked: boolean; unsubscribed: boolean };

/** One newsletter with its text, a preview (links not tracked) and its first 200 addresses, or null (sms.send). */
export function getNewsletter(actor: Actor, id: string): Promise<(Newsletter & { preheader: string | null; body: string; previewHtml: string; rows: NewsletterRow[] }) | null> {
  if (!z.string().uuid().safeParse(id).success) return Promise.resolve(null);
  return asBusiness(actor, "sms.send", async (q, tenantId) => {
    const n = (await readNewsletters(q, tenantId, id))[0];
    if (!n) return null;
    const k = (await q.query<{ preheader: string | null; body: string; links: string[]; from_name: string; postal_address: string }>(`select k.preheader, k.body, k.links, s.from_name, s.postal_address
      from messaging.newsletters k join messaging.email_senders s on s.id = k.sender_id where k.id = $1`, [id])).rows[0];
    const previewHtml = renderNewsletter({ subject: n.subject, preheader: k.preheader, body: k.body, fromName: k.from_name, postalAddress: k.postal_address, links: k.links,
      clickUrl: (i) => k.links[i], openUrl: null, unsubscribeUrl: `${appUrl()}/unsubscribe` }).html;
    const rows = (await q.query(`select id::text, email, status, opened_at is not null opened, clicked_at is not null clicked, unsubscribed_at is not null unsub
      from messaging.newsletter_recipients r where newsletter_id = $1 order by r.id limit 200`, [id])).rows
      .map((r) => ({ id: r.id, email: r.email, status: r.status, opened: r.opened, clicked: r.clicked, unsubscribed: r.unsub }));
    return { ...n, preheader: k.preheader, body: k.body, previewHtml, rows };
  });
}

/** Why a new draft can't be made now, or null. */
async function draftRefusal(q: Queryable, tenantId: string): Promise<string | null> {
  const off = await featureRefusal(q, tenantId, "email");
  if (off) return off;
  await q.query("select pg_advisory_xact_lock(hashtextextended('messaging.newsletter_drafts:' || $1, 0))", [tenantId]);
  const n = Number((await q.query<{ n: string }>("select count(*)::text n from messaging.newsletters where tenant_id = $1 and status = 'draft'", [tenantId])).rows[0].n);
  if (n >= NEWSLETTER_DRAFTS_MAX) return `You have ${NEWSLETTER_DRAFTS_MAX} newsletter drafts. Start or cancel one first.`;
  if (await countMine(q, "sms.newsletter_made", 60) >= NEWSLETTERS_PER_HOUR) return "You’ve made a lot of newsletters this hour. Wait a little, then try again.";
  return null;
}

/** Each address's one-per-mailbox form (Gmail dots, +tags and sister domains folded; migration 0088). */
async function canonicalOf(q: Queryable, emails: string[]): Promise<string[]> {
  if (!emails.length) return [];
  return (await q.query<{ c: string }>("select messaging.canonical_email(e) c from unnest($1::text[]) with ordinality u(e, i) order by i", [emails])).rows.map((r) => r.c);
}

/** Which of these addresses are opted out, written as they are or in their one-per-mailbox form (S-307). */
async function optedOutEmails(q: Queryable, emails: string[]): Promise<Set<number>> {
  const canon = await canonicalOf(q, emails);
  const a = await optedOutPeople(q, emails.map((email) => ({ email })));
  const b = await optedOutPeople(q, canon.map((email) => ({ email })));
  return new Set([...a, ...b]);
}

/**
 * Cleans the addresses, keeps one per mailbox (so a list can't carry the same person twice under two spellings), and
 * drops anyone opted out under either spelling; returns what's left and the counts.
 */
async function keepable(q: Queryable, raw: string[]): Promise<{ keep: string[]; invalid: number; optedOut: number }> {
  const clean: string[] = [];
  let invalid = 0;
  for (const r of raw) { const e = cleanEmail(r); if (e) clean.push(e); else invalid++; }
  const canon = await canonicalOf(q, clean);
  const seen = new Set<string>(), list: string[] = [];
  clean.forEach((e, i) => { if (!seen.has(canon[i])) { seen.add(canon[i]); list.push(e); } });
  const out = await optedOutEmails(q, list);
  return { keep: list.filter((_, i) => !out.has(i)), invalid, optedOut: out.size };
}

const NewIn = z.object({
  name: z.string().trim().min(1, "Name the newsletter.").max(80, "Keep the name to 80 characters."),
  senderId: z.string().uuid({ message: "Choose a From address." }),
  // One line each: a line break could add email headers at a provider that doesn't encode them (S-309).
  subject: z.string().trim().min(1, "Write a subject line.").max(150, "Keep the subject to 150 characters.").regex(/^[^\r\n]+$/, "Keep the subject on one line."),
  preheader: z.string().trim().max(150, "Keep the preview line to 150 characters.").regex(/^[^\r\n]*$/, "Keep the preview line on one line.").optional(),
  body: z.string().trim().min(1, "Write the newsletter.").max(20000, "Keep it to 20,000 characters."),
  emails: z.array(z.string().max(320)).min(1, "Add at least one address.").max(NEWSLETTER_MAX_ADDRESSES, `Add up to ${NEWSLETTER_MAX_ADDRESSES.toLocaleString("en-GB")} addresses at a time.`),
  consent: z.literal(true, { message: "Confirm these people agreed to get your emails." }),
}).strict();

/**
 * Makes a draft newsletter with its addresses (sms.send): an approved From address, the links it carries recorded,
 * addresses cleaned and repeats dropped, anyone on the shared opt-out list left out, consent confirmed. Nothing is
 * charged until Start. Audited.
 */
export function createNewsletter(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ id: string; added: number; invalid: number; optedOut: number }>> {
  const p = NewIn.safeParse(input);
  if (!p.success) return Promise.resolve(fail(p.error.issues[0].message, String(p.error.issues[0].path[0] ?? "")));
  const links = newsletterLinks(p.data.body);
  if (links.length > NEWSLETTER_MAX_LINKS) return Promise.resolve(fail(`Use up to ${NEWSLETTER_MAX_LINKS} different links.`, "body"));
  return asBusiness(actor, "sms.send", async (q, tenantId) => {
    const busy = await draftRefusal(q, tenantId);
    if (busy) return fail(busy);
    const s = (await q.query<{ status: string }>("select status from messaging.email_senders where id = $1 and tenant_id = $2", [p.data.senderId, tenantId])).rows[0];
    if (s?.status !== "approved") return fail("Choose a From address we’ve approved.", "senderId");
    const { keep, invalid, optedOut } = await keepable(q, p.data.emails);
    if (!keep.length) return fail("None of those addresses can get email (not valid, or the person unsubscribed).", "emails");
    const id = (await q.query<{ id: string }>(`insert into messaging.newsletters(tenant_id, name, sender_id, subject, preheader, body, links, recipients, created_by)
      values ($1,$2,$3,$4,$5,$6,$7,$8,app.current_user_id()) returning id::text`,
      [tenantId, p.data.name, p.data.senderId, p.data.subject, p.data.preheader || null, p.data.body, links, keep.length])).rows[0].id;
    await q.query("insert into messaging.newsletter_recipients(newsletter_id, tenant_id, email) select $1, $2, e from unnest($3::text[]) e", [id, tenantId, keep]);
    await audit(q, { action: "sms.newsletter_made", targetType: "newsletter", targetId: id, ...meta4(meta), metadata: { addresses: keep.length, invalid, optedOut, consentConfirmed: true } });
    return { ok: true, message: `${keep.length.toLocaleString("en-GB")} addresses ready. Check the cost, then start.`, data: { id, added: keep.length, invalid, optedOut } };
  });
}

/**
 * "Use again" (the spec's email templates): a new draft with the same From address, subject and text, to the same
 * addresses minus anyone who unsubscribed or opted out since (sms.send). Charged only when started. Audited.
 */
export function copyNewsletter(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ id: string; added: number }>> {
  const p = z.object({ id: z.string().uuid() }).strict().safeParse(input);
  if (!p.success) return Promise.resolve(fail("We couldn’t find that newsletter."));
  return asBusiness(actor, "sms.send", async (q, tenantId) => {
    const k = (await q.query<{ name: string; sender_id: string; subject: string; preheader: string | null; body: string; links: string[]; sender_ok: boolean }>(
      `select k.name, k.sender_id::text, k.subject, k.preheader, k.body, k.links, s.status = 'approved' sender_ok
         from messaging.newsletters k join messaging.email_senders s on s.id = k.sender_id where k.id = $1 and k.tenant_id = $2`, [p.data.id, tenantId])).rows[0];
    if (!k) return fail("We couldn’t find that newsletter.");
    if (!k.sender_ok) return fail("Its From address is no longer approved. Make a new newsletter with another one.");
    const busy = await draftRefusal(q, tenantId);
    if (busy) return fail(busy);
    const emails = (await q.query<{ e: string }>("select email e from messaging.newsletter_recipients where newsletter_id = $1 and unsubscribed_at is null and status <> 'opted_out'", [p.data.id])).rows.map((r) => r.e);
    const { keep } = await keepable(q, emails);
    if (!keep.length) return fail("Everyone on it has unsubscribed. Make a new newsletter with new addresses.");
    const id = (await q.query<{ id: string }>(`insert into messaging.newsletters(tenant_id, name, sender_id, subject, preheader, body, links, recipients, copy_of, created_by)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,app.current_user_id()) returning id::text`,
      [tenantId, `${k.name} (copy)`.slice(0, 80), k.sender_id, k.subject, k.preheader, k.body, k.links, keep.length, p.data.id])).rows[0].id;
    await q.query("insert into messaging.newsletter_recipients(newsletter_id, tenant_id, email) select $1, $2, e from unnest($3::text[]) e", [id, tenantId, keep]);
    await audit(q, { action: "sms.newsletter_made", targetType: "newsletter", targetId: id, ...meta4(meta), metadata: { addresses: keep.length, copyOf: p.data.id, consentConfirmed: true } });
    return { ok: true, message: `Copied with ${keep.length.toLocaleString("en-GB")} addresses. Check the cost, then start.`, data: { id, added: keep.length } };
  });
}

/** What a draft will cost before Start: addresses, price per email, total and the balance. */
export type NewsletterCost = { addresses: number; priceUcr: number | null; totalCredits: number; balance: number };

/** The cost of a draft (sms.send), worked out the way start_newsletter charges it. */
export function newsletterCost(actor: Actor, id: string): Promise<NewsletterCost | null> {
  if (!z.string().uuid().safeParse(id).success) return Promise.resolve(null);
  return asBusiness(actor, "sms.send", async (q, tenantId) => {
    const c = await costIn(q, id);
    if (!c) return null;
    return { ...c, balance: await balance(q, tenantId) };
  });
}

async function costIn(q: Queryable, id: string): Promise<{ addresses: number; priceUcr: number | null; totalCredits: number } | null> {
  const r = (await q.query<{ n: string; p: string | null }>(`select (select count(*) from messaging.newsletter_recipients v where v.newsletter_id = k.id)::text n, messaging.my_email_price()::text p
      from messaging.newsletters k where k.id = $1`, [id])).rows[0];
  if (!r) return null;
  const n = Number(r.n), p = r.p === null ? null : Number(r.p);
  return { addresses: n, priceUcr: p, totalCredits: p === null ? 0 : Math.ceil((p * n) / UCR) };
}

const DB_REFUSAL: [RegExp, string][] = [
  [/not found/, "We couldn’t find that newsletter. Open your list again."],
  [/already started/, "This newsletter has already started."],
  [/no addresses/, "Add addresses first."],
  [/sender not approved/, "Its From address isn’t approved. Choose another one in a new newsletter."],
  [/no email price/, "Email prices aren’t set yet. Ask us under Support."],
  [/not enough credits/, "Your balance doesn’t cover this newsletter. Top up, then start it."],
  [/email sending is off/, "Email newsletters are switched off for your business. Contact us to turn them back on."],
];

/**
 * Starts a draft (sms.send): checks a provider can take email, the business's switches and standing and the staff
 * allowance, then charges and starts it in one database step (messaging.start_newsletter). Emails go out from the
 * next run of the scheduled job. Audited.
 */
export function startNewsletter(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ credits: number }>> {
  const p = z.object({ id: z.string().uuid() }).strict().safeParse(input);
  if (!p.success) return Promise.resolve(fail("We couldn’t find that newsletter. Open your list again."));
  return asBusiness(actor, "sms.send", async (q, tenantId) => {
    if (!await emailOn(q)) return fail(new EmailUnavailable().message);
    const off = await featureRefusal(q, tenantId, "web") ?? await featureRefusal(q, tenantId, "email");
    if (off) return fail(off);
    try { await assertWritable(q, tenantId, actor.role === "owner" ? "owner" : "team"); }
    catch (e) { if (e instanceof ReadOnlyAccount) return fail(e.message); throw e; }
    const cost = await costIn(q, p.data.id);
    if (!cost) return fail("We couldn’t find that newsletter. Open your list again.");
    if (await pausedIn(q, tenantId)) return fail(PAUSED_MESSAGE);
    const refusal = await allowanceRefusal(q, tenantId, actor, cost.totalCredits * UCR);
    if (refusal) return fail(refusal.replace("This campaign", "This newsletter"));
    await q.query("savepoint newsletter_start");
    let credits: number;
    try { credits = (await q.query<{ c: number }>("select messaging.start_newsletter($1) c", [p.data.id])).rows[0].c; }
    catch (e) {
      await q.query("rollback to savepoint newsletter_start");
      const hit = DB_REFUSAL.find(([re]) => re.test(String((e as Error).message)));
      if (hit) return fail(hit[1]);
      throw e;
    }
    await audit(q, { action: "sms.newsletter_started", targetType: "newsletter", targetId: p.data.id, ...meta4(meta), metadata: { credits } });
    return { ok: true, message: `Started. ${credits.toLocaleString("en-GB")} credits charged; emails go out over the next few minutes.`, data: { credits } };
  });
}

/** Stops a draft or a newsletter that is sending (sms.send): emails not yet sent won't go. No refund. Audited. */
export function stopNewsletter(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  const p = z.object({ id: z.string().uuid() }).strict().safeParse(input);
  if (!p.success) return Promise.resolve(fail("We couldn’t find that newsletter."));
  return asBusiness(actor, "sms.send", async (q, tenantId) => {
    const r = await q.query("update messaging.newsletters set status = 'stopped' where id = $1 and tenant_id = $2 and status in ('draft','sending')", [p.data.id, tenantId]);
    if (!r.rowCount) return fail("That newsletter has already finished or stopped.");
    await audit(q, { action: "sms.newsletter_stopped", targetType: "newsletter", targetId: p.data.id, ...meta4(meta) });
    return { ok: true, message: "Stopped. No more emails go out.", data: undefined };
  });
}

// ---------- The scheduled job and the link routes ----------

type Content = { tenantId: string; from: string; fromName: string; replyTo: string | null; postal: string; subject: string; preheader: string | null; body: string; links: string[] };

/** A newsletter's content and sender, read in the business's own context. */
async function contentOf(tenantId: string, newsletterId: string): Promise<Content | null> {
  return withSystem(tenantId, async (q) => {
    const r = (await q.query(`select s.from_email, s.from_name, s.reply_to, s.postal_address, s.status, k.subject, k.preheader, k.body, k.links
      from messaging.newsletters k join messaging.email_senders s on s.id = k.sender_id where k.id = $1`, [newsletterId])).rows[0];
    // A From address refused after the start can't send any more of it.
    if (!r || r.status !== "approved") return null;
    return { tenantId, from: r.from_email, fromName: r.from_name, replyTo: r.reply_to, postal: r.postal_address, subject: r.subject, preheader: r.preheader, body: r.body, links: r.links };
  });
}

/** The public link for a recipient's token. */
export const newsletterUrl = (kind: "o" | "c" | "u", token: string, n?: number) => `${appUrl()}/api/nl/${kind}/${token}${n === undefined ? "" : `/${n}`}`;

/**
 * The scheduled job's newsletter step: claims a batch in turns across newsletters, checks the opt-out list again,
 * then sends each email with its own token (only the hash is kept), no transaction held over the provider call. An
 * email no provider can take now goes back to waiting; one every provider refuses ends failed.
 */
export async function runNewsletters(): Promise<{ sent: number; optedOut: number; failed: number; retry: number }> {
  const sys = <T>(fn: (q: Queryable) => Promise<T>) => withPlatform({ userId: SYSTEM_USER_ID }, fn);
  let sent = 0, optedOut = 0, failed = 0, retry = 0;
  const batch = await sys(async (q) => (await q.query<{ id: string; newsletter_id: string; tenant_id: string; email: string }>(
    "select id::text, newsletter_id::text, tenant_id::text, email from messaging.claim_newsletter_emails($1)", [EMAILS_PER_RUN])).rows);
  if (!batch.length) return { sent, optedOut, failed, retry };
  const stop = await sys((q) => optedOutEmails(q, batch.map((b) => b.email)));
  const content = new Map<string, Content | null>();
  for (const [i, b] of batch.entries()) {
    if (stop.has(i)) { await sys((q) => q.query("select messaging.set_newsletter_email($1, 'opted_out', null, null, null)", [b.id])); optedOut++; continue; }
    if (!content.has(b.newsletter_id)) content.set(b.newsletter_id, await contentOf(b.tenant_id, b.newsletter_id));
    const c = content.get(b.newsletter_id);
    if (!c) { await sys((q) => q.query("select messaging.set_newsletter_email($1, 'failed', null, null, null)", [b.id])); failed++; continue; }
    // The same row always gets the same token, and its hash is stored before the provider is asked, so the links in
    // an email the provider took while our call failed still work (S-306).
    const token = newsletterToken(b.id);
    await sys((q) => q.query("select messaging.set_newsletter_email($1, 'sending', null, null, $2)", [b.id, hashToken(token)]));
    const unsub = newsletterUrl("u", token);
    const { html, text } = renderNewsletter({ subject: c.subject, preheader: c.preheader, body: c.body, fromName: c.fromName, postalAddress: c.postal, links: c.links,
      clickUrl: (n) => newsletterUrl("c", token, n), openUrl: newsletterUrl("o", token), unsubscribeUrl: unsub });
    try {
      const r = await withSystem(b.tenant_id, (q) => sendBulkEmail(q, { from: c.from, fromName: c.fromName, replyTo: c.replyTo, to: b.email, subject: c.subject, html, text, ref: `nl-${b.id}`, listUnsubscribe: unsub }));
      await sys((q) => q.query("select messaging.set_newsletter_email($1, 'sent', $2, $3, $4)", [b.id, r.via, r.providerRef, hashToken(token)]));
      sent++;
    } catch (e) {
      if (e instanceof EmailRefused) { await sys((q) => q.query("select messaging.set_newsletter_email($1, 'failed', null, null, null)", [b.id])); failed++; continue; }
      if (!(e instanceof EmailUnavailable)) throw e;
      await sys((q) => q.query("select messaging.set_newsletter_email($1, 'waiting', null, null, null)", [b.id]));
      retry++;
    }
  }
  return { sent, optedOut, failed, retry };
}

/**
 * What a recipient's link did (the public routes, nobody signed in): counts an open or a click, or unsubscribes the
 * address from that business (its opt-out list, so no product of that business emails it again). A click returns the
 * stored link to send the person on to. Unknown or malformed tokens do nothing.
 */
export async function newsletterEvent(token: string, kind: "open" | "click" | "unsubscribe", link = 0): Promise<{ link: string | null; found: boolean }> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token) || !Number.isInteger(link) || link < 0 || link >= NEWSLETTER_MAX_LINKS) return { link: null, found: false };
  const r = await withPlatform({ userId: SYSTEM_USER_ID }, async (q) => (await q.query<{ tenant_id: string; email: string; link: string | null }>(
    "select tenant_id::text, email, link from messaging.newsletter_event($1, $2, $3)", [hashToken(token), kind, link])).rows[0]);
  if (!r) return { link: null, found: false };
  // Recorded as written and in its one-per-mailbox form, so another spelling of the same mailbox is stopped too (S-307).
  if (kind === "unsubscribe") await withSystem(r.tenant_id, async (q) => {
    for (const email of new Set([r.email, ...(await canonicalOf(q, [r.email]))])) await recordOptOut(q, { email, note: "Unsubscribed from an email newsletter" });
  });
  return { link: r.link, found: true };
}

// ---------- Spam complaints (finding IND-017) ----------

/** Where the mailbox providers draw their lines: warn under 0.1%, stop at 0.3% (Gmail and Yahoo bulk sender rules). */
export const COMPLAINT_WARN = 0.001;
/** The complaint rate at which newsletters stop. migration 0117 holds the same figure. */
export const COMPLAINT_STOP = 0.003;
/** Fewer complaints than this never stop a business, so one unhappy person on a small list doesn't. */
export const COMPLAINT_MIN = 3;
/** What a business is told while its newsletters are paused. */
export const PAUSED_MESSAGE = "Your newsletters are paused because too many people marked them as spam. Contact support to talk it through; we lift the pause once the list is cleaned.";

/** How a business stands on spam complaints over 30 days. */
export function complaintLevel(sent: number, complaints: number): "ok" | "warn" | "stop" {
  if (complaints >= COMPLAINT_MIN && complaints >= sent * COMPLAINT_STOP) return "stop";
  return complaints > 0 && complaints >= sent * COMPLAINT_WARN ? "warn" : "ok";
}

async function pausedIn(q: Queryable, tenantId: string): Promise<boolean> {
  return !!(await q.query("select 1 from messaging.email_pauses where tenant_id = $1 and lifted_at is null", [tenantId])).rowCount;
}

/** Whether this business's newsletters are paused for complaints (sms.send), for the email page. */
export function myEmailPaused(actor: Actor): Promise<boolean> {
  return asBusiness(actor, "sms.send", (q, tenantId) => pausedIn(q, tenantId));
}

/**
 * Records a spam complaint the email partner reported for one email (its id at that partner). The address is
 * unsubscribed from the business, the owner is warned at 0.1% over 30 days, and at 0.3% (and 3 complaints) the
 * business's newsletters stop until the super admin lifts the pause. Called by the partner's feedback webhook, which
 * comes with the first real email partner; nothing here trusts the caller beyond the partner's own id for the email.
 */
export async function recordEmailComplaint(via: string, providerRef: string): Promise<{ found: boolean; level?: "ok" | "warn" | "stop"; paused?: boolean }> {
  if (!via || !providerRef || via.length > 60 || providerRef.length > 200) return { found: false };
  const r = await withPlatform({ userId: SYSTEM_USER_ID }, async (q) => (await q.query<{ tenant_id: string; email: string; sent: number; complaints: number; paused: boolean }>(
    "select tenant_id::text, email, sent, complaints, paused from messaging.email_complaint($1, $2)", [via, providerRef])).rows[0]);
  if (!r) return { found: false };
  const level = complaintLevel(r.sent, r.complaints);
  await withSystem(r.tenant_id, async (q) => {
    for (const email of new Set([r.email, ...(await canonicalOf(q, [r.email]))])) await recordOptOut(q, { email, note: "Marked a newsletter as spam" });
    const rate = `${r.complaints.toLocaleString("en-GB")} of ${r.sent.toLocaleString("en-GB")} emails in 30 days were marked as spam`;
    if (r.paused) await addNotice(q, { tenantId: r.tenant_id, audience: "managers", kind: "email_complaints", link: "/sms/email",
      text: `Newsletters paused: ${rate}. Mailbox providers block senders at 0.3%. Contact support to lift the pause.`, dedupe: `email-paused-${new Date().toISOString().slice(0, 10)}` });
    else if (level === "warn") await addNotice(q, { tenantId: r.tenant_id, audience: "managers", kind: "email_complaints", link: "/sms/email",
      text: `Watch your list: ${rate}. Newsletters pause at 0.3%. Send only to people who asked for them.`, dedupe: `email-warn-${new Date().toISOString().slice(0, 10)}` });
  });
  return { found: true, level, paused: r.paused };
}

/** A pause for complaints, for the console. */
export type EmailPause = { id: string; tenantId: string; pausedAt: Date; sent: number; complaints: number; liftedAt: Date | null; liftNote: string | null };

/** Pauses in force first, then the last lifted ones (platform.sms.manage). */
export function consoleEmailPauses(actor: Actor): Promise<EmailPause[]> {
  return asPlatform(actor, async (q) => (await q.query(`select id::text, tenant_id::text, paused_at, sent, complaints, lifted_at, lift_note from messaging.email_pauses
    order by (lifted_at is null) desc, paused_at desc limit 100`)).rows.map((r) => ({ id: r.id, tenantId: r.tenant_id, pausedAt: r.paused_at, sent: r.sent, complaints: r.complaints, liftedAt: r.lifted_at, liftNote: r.lift_note })));
}

/** Lifts a pause once the super admin has talked it through with the business (platform.sms.manage). A note is required. Audited. */
export function liftEmailPause(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  const p = z.object({ id: z.string().regex(/^\d{1,18}$/), note: z.string().trim().min(5, "Say what the business changed, so the record shows why.").max(300) }).strict().safeParse(input);
  if (!p.success) return Promise.resolve(fail(p.error.issues[0].path[0] === "note" ? p.error.issues[0].message : "We couldn’t find that pause.", p.error.issues[0].path[0] === "note" ? "note" : undefined));
  return asPlatform(actor, async (q) => {
    const r = await q.query<{ tenant_id: string }>(`update messaging.email_pauses set lifted_at = now(), lifted_by = app.current_user_id(), lift_note = $2
      where id = $1 and lifted_at is null returning tenant_id::text`, [p.data.id, p.data.note]);
    if (!r.rows[0]) return fail("That pause is already lifted.");
    await audit(q, { action: "sms.email_pause_lifted", targetType: "email_pause", targetId: p.data.id, ...meta4(meta), tenantId: r.rows[0].tenant_id, metadata: { note: p.data.note } });
    return { ok: true, message: "Lifted. Its newsletters go out again.", data: undefined };
  });
}

/** Newsletters for the console (platform.sms.manage): the last 30 days per business, counts only, never addresses. */
export function emailTraffic(actor: Actor): Promise<{ tenantId: string; newsletters: number; sent: number; opened: number; credits: number }[]> {
  return asPlatform(actor, async (q) => (await q.query("select * from messaging.email_traffic()")).rows
    .map((r) => ({ tenantId: r.tenant_id, newsletters: Number(r.newsletters), sent: Number(r.sent), opened: Number(r.opened), credits: Number(r.credits) })));
}
