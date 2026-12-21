/**
 * One-to-one email from the rep's (or owner's) own connected mailbox: the lead page's Email panel and the setup page's
 * test email. The business's rules are applied here, on the server, before anything reaches the mailbox:
 *  - never to someone on the shared opt-out list, the business's do-not-contact list (address or whole domain), or an
 *    address that bounced or unsubscribed before;
 *  - with "Hold contacts with unverified emails" on (the default), only to verified addresses;
 *  - the owner's compliance footer (postal address + opt-out) is added to every prospecting email, and sending is refused
 *    until there is one (CAN-SPAM);
 *  - at most the owner's daily limit per mailbox (and the platform's hard cap behind it).
 * Replies come back through the integrations module's reply job as email.replied / prospect.unsubscribed events.
 */
import "server-only";
import { z } from "zod";
import type { Actor } from "@/modules/identity/permissions";
import { userNames } from "@/modules/identity/directory";
import { mySignature } from "@/modules/identity/profile";
import { isOptedOut } from "@/modules/privacy";
import { ukOrEu } from "@/shared/compliance/regions";
import { companyMailbox, myMailbox, MailboxRefused, outreach, type CompanyMail, type MyMailbox } from "@/modules/integrations";
import { log, ok, read, refuse, run, writable, type Ctx, type Meta, type Result } from "./common";
import { ownLead } from "./leads";
import * as R from "./repo";

/** The daily sending limits an owner can choose per mailbox. */
export const DAILY_LIMITS = [25, 50, 100, 200] as const;
/**
 * Emails one mailbox may send in a day unless the owner chooses another limit. Keeps new mailboxes out of spam
 * folders.
 */
export const DEFAULT_DAILY_LIMIT = 50;

type EmailSettings = { footer: string; dailyLimit: number; holdUnverified: boolean; privacyUrl: string | null };
async function settings(c: Ctx): Promise<EmailSettings> {
  const s = (await R.getSetup(c.q, c.tenantId)) as Record<string, Record<string, unknown> | undefined>;
  const footer = typeof s.email?.footer === "string" ? s.email.footer.trim().slice(0, 600) : "";
  const n = Number(s.email?.dailyLimit);
  // Only a real https link counts: the notice points people at it, so a typo would leave them nowhere to go.
  const url = typeof s.email?.privacyUrl === "string" ? s.email.privacyUrl.trim().slice(0, 300) : "";
  const privacyUrl = /^https:\/\/[^\s/]+\.[^\s]+$/i.test(url) ? url : null;
  return { footer, dailyLimit: (DAILY_LIMITS as readonly number[]).includes(n) ? n : DEFAULT_DAILY_LIMIT, holdUnverified: s.review?.holdUnverified !== false, privacyUrl };
}

const domainOf = (email: string) => email.slice(email.lastIndexOf("@") + 1).toLowerCase();
async function onDoNotContact(c: Ctx, email: string): Promise<boolean> {
  const blocked = await R.suppressedValues(c.q, c.tenantId);
  return blocked.has(email.toLowerCase()) || blocked.has(domainOf(email));
}

/** The email panel on a lead: the person's mailbox, today's count and whether this lead can be emailed. */
export type EmailPanel = {
  mailbox: MyMailbox;
  /** Why this lead can't be emailed from here, if it can't. */
  blocked: string | null;
  dailyLimit: number;
  /** The owner hasn't added a compliance footer yet (sending is refused until they do). */
  needsFooter: boolean;
  /** The latest conversation with this lead from the person's own mailbox, for "send as a reply". */
  thread: { at: string; replied: boolean } | null;
};

/** The signed-in person's own mailbox, for Your settings and the owner's Email & deliverability page. */
export function myMailboxStatus(actor: Actor): Promise<Result<{ mailbox: MyMailbox; dailyLimit: number; needsFooter: boolean }>> {
  return read(actor, async (c) => {
    const s = await settings(c);
    return { mailbox: await myMailbox.status(c.q), dailyLimit: s.dailyLimit, needsFooter: !s.footer };
  });
}

/** The lead page's Email panel: the person's mailbox, whether this lead can be emailed, and the latest thread. */
export function emailPanel(actor: Actor, leadId: string): Promise<Result<EmailPanel | null>> {
  return read(actor, async (c) => {
    const l = await ownLead(c, leadId);
    if (!l) return null;
    const s = await settings(c);
    const mailbox = await myMailbox.status(c.q);
    const t = await myMailbox.lastThreadFor(c.q, l.id);
    return { mailbox, blocked: await whyBlocked(c, l, s), dailyLimit: s.dailyLimit, needsFooter: !s.footer, thread: t ? { at: t.at.toISOString(), replied: t.replied } : null };
  });
}

async function whyBlocked(c: Ctx, l: { email: string | null; contactId: string }, s: EmailSettings): Promise<string | null> {
  if (!l.email) return "Reveal this person’s email first.";
  if (await isOptedOut(c.q, { email: l.email })) return "This person asked not to be contacted.";
  if (await onDoNotContact(c, l.email)) return "This address is on your do-not-contact list.";
  if (await outreach.isBlocked(c.q, l.email)) return "This address bounced or unsubscribed before, so it can’t be emailed.";
  if (s.holdUnverified && (await R.getContact(c.q, c.tenantId, l.contactId))?.verified !== true) return "This email isn’t verified yet, and your business holds unverified emails for review.";
  return null;
}

const Send = z.object({
  leadId: z.string(),
  subject: z.string().trim().min(1, "Add a subject.").max(200, "Keep the subject under 200 characters."),
  body: z.string().trim().min(1, "Write your message.").max(10_000, "Keep the message under 10,000 characters."),
  asReply: z.boolean().default(false),
});

/** The sender's own signature (My profile) goes under their words, above the footer. */
export const withSignature = (body: string, signature: string) => (signature.trim() ? `${body.replace(/\s+$/, "")}\n\n${signature.trim()}` : body);
/**
 * The "where we got your details" notice (UK and EU GDPR Article 14, finding IND-007). It goes on the first email to a
 * person in the UK or EU whose details came from a data provider, never naming the provider (businesses never see it).
 */
export const SOURCE_NOTICE = "Why you’re hearing from us: we found your work contact details in a business contact database. We use them only to contact you about our services. To see what we hold, or to have it deleted, just reply.";

/**
 * Whether this email needs the notice: the contact came from a data provider (not the business's own import), the person
 * looks to be in the UK or EU, and nobody here has emailed them before (a sequence email counts as contact too).
 */
async function needsSourceNotice(c: Ctx, l: { id: string; email: string | null; phone: string | null; contactId: string }): Promise<boolean> {
  if (!ukOrEu({ email: l.email, phone: l.phone })) return false;
  if ((await R.contactSource(c.q, c.tenantId, l.contactId)) === "own") return false;
  return !(await R.contactedByEmail(c.q, c.tenantId, l.id));
}

/** The footer goes under every prospecting email, separated the usual way. */
export const withFooter = (body: string, footer: string) => `${body.replace(/\s+$/, "")}\n\n--\n${footer}`;

async function senderName(c: Ctx): Promise<string> {
  return (await userNames(c.q, [c.userId])).get(c.userId) ?? "";
}

const refusal = (e: unknown): never => { if (e instanceof MailboxRefused) return refuse(e.message); throw e; };

/** Sends an email to the lead from the signed-in person's own mailbox, after every rule above. Audited and on the timeline. */
export function sendLeadEmail(actor: Actor, meta: Meta, input: z.input<typeof Send>): Promise<Result<{ demo: boolean }>> {
  return run(actor, "sales.workspace", async (c) => {
    await writable(c);
    const s = Send.parse(input);
    const l = (await ownLead(c, s.leadId, { forWrite: true }))!;
    const set = await settings(c);
    const why = await whyBlocked(c, l, set);
    if (why) refuse(why);
    if (!set.footer) refuse(c.isOwner ? "Add your compliance footer (postal address and opt-out) in Sales setup → Email & deliverability first."
      : "Your owner needs to add the compliance footer in Sales setup before anyone can email from here.");
    const notice = await needsSourceNotice(c, l);
    if (notice && !set.privacyUrl) refuse(c.isOwner ? "This person is in the UK or EU, so the first email must say where their details came from. Add your privacy notice link in Sales setup → Email & deliverability first."
      : "This person is in the UK or EU, so the first email must say where their details came from. Your owner needs to add a privacy notice link in Sales setup first.");
    const footer = notice ? `${SOURCE_NOTICE} Privacy notice: ${set.privacyUrl}\n\n${set.footer}` : set.footer;
    if ((await myMailbox.sentToday(c.q)) >= set.dailyLimit) refuse(`You’ve reached today’s limit of ${set.dailyLimit} emails from your mailbox. It resets at midnight UTC.`);
    const thread = s.asReply ? await myMailbox.lastThreadFor(c.q, l.id) : null;
    const r = await myMailbox.send(c.q, actor, { to: l.email!, subject: s.subject, text: withFooter(withSignature(s.body, await mySignature(c.q)), footer), fromName: await senderName(c), leadId: l.id,
      threadKey: thread?.threadKey ?? null }).catch(refusal);
    await R.addActivity(c.q, c.tenantId, { leadId: l.id, userId: c.userId, kind: "email", outcome: null, notes: `Emailed from your mailbox: “${s.subject.slice(0, 120)}”${r.demo ? " (demo, not sent)" : ""}` });
    await log(c, meta, { action: "lead.emailed", targetType: "lead", targetId: l.id, label: `Emailed ${l.name} from their own mailbox` });
    return ok({ demo: r.demo }, r.demo ? "Demo mailbox: nothing was really sent." : `Sent to ${l.name}`);
  });
}

/** Sends a test email to the person's own address, with the business's footer, so they can see how it arrives. */
export function sendTestEmail(actor: Actor, meta: Meta): Promise<Result<{ demo: boolean }>> {
  return run(actor, "sales.workspace", async (c) => {
    const mb = await myMailbox.status(c.q);
    if (mb.state === "not_connected") refuse("Connect your mailbox first.");
    if (mb.state === "needs_reconnect") refuse("Your mailbox sign-in stopped working. Connect it again.");
    const to = mb.state === "connected" ? mb.address : "demo@example.com";
    const set = await settings(c);
    const body = "This is a test from Prove and Launch. If you can read it, emails to your leads will go out from this mailbox.";
    const r = await myMailbox.send(c.q, actor, { to, subject: "Test email from Prove and Launch", text: set.footer ? withFooter(body, set.footer) : body,
      fromName: await senderName(c), leadId: null }).catch(refusal);
    await log(c, meta, { action: "mailbox.test_sent", targetType: "user", targetId: c.userId, label: "Sent a test email to their own mailbox" });
    return ok({ demo: r.demo }, r.demo ? "Demo mailbox: nothing was really sent." : `Test email sent to ${to}. Check your inbox.`);
  });
}

const Connect = z.object({
  preset: z.string().max(40), address: z.string().max(254), password: z.string().max(200), username: z.string().max(320).optional(),
  imapHost: z.string().max(253).optional(), smtpHost: z.string().max(253).optional(), smtpPort: z.coerce.number().int().optional(),
});

/** Connects the signed-in person's own IMAP/SMTP mailbox with an app password (checked before it's saved). */
export function connectMailbox(actor: Actor, meta: Meta, input: z.input<typeof Connect>): Promise<Result<{ address: string }>> {
  return run(actor, "sales.workspace", async (c) => {
    const p = Connect.parse(input);
    const r = await myMailbox.connectWithPassword(c.q, actor, p);
    if (!r.ok) return refuse(r.error, r.field ?? undefined);
    await log(c, meta, { action: "mailbox.connected", targetType: "user", targetId: c.userId, label: "Connected their own mailbox" });
    return ok({ address: r.address }, `Connected ${r.address}`);
  });
}

/** Disconnects the signed-in person's own mailbox. */
export function disconnectMailbox(actor: Actor, meta: Meta): Promise<Result<undefined>> {
  return run(actor, "sales.workspace", async (c) => {
    await myMailbox.disconnect(c.q, actor);
    await log(c, meta, { action: "mailbox.disconnected", targetType: "user", targetId: c.userId, label: "Disconnected their own mailbox" });
    return ok(undefined, "Mailbox disconnected");
  });
}

/** Owner: the business's company email account (Google Workspace or Microsoft 365) for the Email & deliverability page. */
export function companyMailStatus(actor: Actor): Promise<Result<CompanyMail>> {
  return run(actor, "integrations.connect", async (c) => ok(await companyMailbox.status(c.q)));
}

/** Owner: checks the company email account still lets us send (the integrations module records and audits the answer). */
export function checkCompanyMail(actor: Actor): Promise<Result<undefined>> {
  return run(actor, "integrations.connect", async (c) => {
    const r = await companyMailbox.check(c.q, actor);
    // Returned, not thrown, so the recorded answer (and its audit row) is kept.
    return r.ok ? ok(undefined, "Company email is working. Everyone can send from their own work address.") : { ok: false as const, error: r.error };
  });
}

/** Owner: disconnects the company email account (audited by the integrations module). */
export function disconnectCompanyMail(actor: Actor): Promise<Result<undefined>> {
  return run(actor, "integrations.connect", async (c) => {
    await companyMailbox.disconnect(c.q, actor);
    return ok(undefined, "Company email disconnected");
  });
}

/** Owner: the team's mailboxes (who is connected, whether it works, sent today), with names. */
export function teamMailboxes(actor: Actor) {
  return run(actor, "team.manage", async (c) => {
    const rows = await myMailbox.team(c.q, actor);
    const names = await userNames(c.q, rows.map((r) => r.userId));
    return ok(rows.map((r) => ({ ...r, name: names.get(r.userId) ?? "Someone on your team" })));
  });
}
