/**
 * Each person's own mailbox: Gmail, Outlook / Microsoft 365, or any IMAP/SMTP provider (Yahoo, iCloud, Zoho, AOL,
 * Fastmail, GMX, others) with an app password. One mailbox per person. Feature code (the sales module) calls these
 * through the facade and never sees a token, a password, an adapter or a provider id.
 *
 * - Sending: the caller has already applied the business's rules (opt-outs, do-not-contact list, footer, owner's daily
 *   limit); this adds a platform-wide hard cap, sends from the person's own address, keeps only ids and a recipient
 *   fingerprint, audits the send and publishes email.sent for the lead.
 * - Replies: a scheduled job reads each mailbox's replies to threads we started (never the rest of the inbox), publishes
 *   email.replied, and a reply that clearly says stop opts the person out everywhere and publishes prospect.unsubscribed.
 * - With no live mailbox adapter switched on, the demo mailbox answers (marked demo), so the app runs with no keys.
 * - A person with no mailbox of their own sends through the business's company account (Google Workspace or Microsoft
 *   365, company-mail.ts) from their own work sign-in address, when the owner connected one. Their own mailbox wins.
 */
import "server-only";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Queryable } from "@/shared/db/client";
import { withTenant } from "@/shared/db/tenant";
import { audit } from "@/shared/security/audit";
import { publish } from "@/shared/events/outbox";
import { assertCan, type Actor } from "@/platform/identity";
import { hashSubject, recordOptOut } from "@/platform/privacy";
import { getAdapter, isSwitchedOn, listAdapters, unbound } from "./catalog";
import { invoke } from "./call";
import { ProviderUnavailable } from "./contract";
import { ProviderError } from "./errors";
import { Unsupported, type IncomingReply, type MailThreadRef, type OutgoingEmail } from "./ports";
import { asPlatform } from "./runtime";
import { disconnectUserConnection, listUserConnections, markUserConnectionRejected, saveUserConnection, type UserConnectionSummary } from "./user-connections";
import { GMAIL_KEY, gmailReadsReplies } from "./adapters/gmail";
import { OUTLOOK_KEY } from "./adapters/outlook-mail";
import { Credentials, IMAP_SMTP_KEY, PRESETS, isSafeHost, presetOf } from "./adapters/imap-smtp";
import { GOOGLE_CLIENT_ID_ENV } from "./adapters/google-calendar";
import { MICROSOFT_CLIENT_ID_ENV } from "./adapters/microsoft-calendar";
import { isAddress, isClearOptOut, newMessageId, stopsCalls } from "./adapters/mime";
import { decryptForTenant, encryptForTenant } from "@/shared/security/crypto";
import { companyRejected, companySender, companyToken, type CompanyMailKey } from "./company-mail";
import { MICROSOFT_365_MAIL_KEY } from "./adapters/company-mail";

/** The adapters that can serve a person's own mailbox. */
export const MAILBOX_KEYS = [GMAIL_KEY, OUTLOOK_KEY, IMAP_SMTP_KEY] as const;
/** A mailbox a person can connect: Gmail, Outlook, or any other provider by IMAP/SMTP with an app password. */
export type MailboxKey = (typeof MAILBOX_KEYS)[number];
/** The most any one mailbox may send in a day through us, whatever the owner sets (deliverability and abuse limit). */
export const HARD_DAILY_CAP = 500;
/** Replies are looked for in threads started in the last 30 days, every 15 minutes. */
export const THREAD_WINDOW_DAYS = 30;
/** How often replies are looked for. */
export const REPLY_CHECK_MS = 15 * 60_000;
/** Ids and fingerprints are kept this long, then deleted. */
export const RETENTION_DAYS = 180;
/** Failed app-password checks allowed per person in CONNECT_WINDOW_MS. */
export const CONNECT_TRIES = 5;
/** The window that CONNECT_TRIES counts in. Limits password guessing through the connect form. */
export const CONNECT_WINDOW_MS = 15 * 60_000;

const LABEL: Record<MailboxKey, string> = { Gmail: "Gmail", Outlook: "Outlook", ImapSmtp: "Email" };
const CLIENT_ID_ENV: Partial<Record<MailboxKey, string>> = { Gmail: GOOGLE_CLIENT_ID_ENV, Outlook: MICROSOFT_CLIENT_ID_ENV };
const isMailboxKey = (k: string): k is MailboxKey => (MAILBOX_KEYS as readonly string[]).includes(k);

/** One way to connect a mailbox, for the person's choice list: sign in with the provider, or an app password. */
export type MailboxChoice = { key: MailboxKey; label: string; kind: "sign_in" | "app_password" };
/** A known email provider for the app-password form (host names filled in for the person). */
export type PresetChoice = { key: string; label: string; help: string };
/** Why the company account can't send for this person (shown on their card), when the business connected one. */
export type CompanyNote = { label: string; reason: "not_active" | "off_domain" | "no_email" | "unverified" };
/**
 * What a person sees on their mailbox card: demo mode, not connected (with choices), or connected with today's send
 * count. Never includes the password or token.
 */
export type MyMailbox =
  | { state: "demo" }
  | { state: "not_connected"; choices: MailboxChoice[]; presets: PresetChoice[]; company?: CompanyNote }
  | { state: "connected" | "needs_reconnect"; key: MailboxKey | CompanyMailKey; label: string; address: string; readsReplies: boolean; sentToday: number;
      choices: MailboxChoice[]; presets: PresetChoice[];
      /** Sending through the business's company account (the owner manages it; the person has nothing to disconnect). */
      viaCompany?: boolean };

/** Mailboxes a person can connect right now: switched on and, for sign-in providers, with the app's client id set. */
export function mailboxChoices(): MailboxChoice[] {
  return listAdapters().filter((d) => isMailboxKey(d.key) && d.ownership === "user" && !!d.ports.mailbox && isSwitchedOn(d)
    && (d.key === IMAP_SMTP_KEY || (!!d.oauth?.authorizeUrl && !!process.env[CLIENT_ID_ENV[d.key as MailboxKey] ?? ""])))
    .map((d) => ({ key: d.key as MailboxKey, label: LABEL[d.key as MailboxKey], kind: d.key === IMAP_SMTP_KEY ? "app_password" as const : "sign_in" as const }));
}
const presetChoices = (choices: MailboxChoice[]): PresetChoice[] =>
  choices.some((c) => c.key === IMAP_SMTP_KEY) ? [...PRESETS.map((p) => ({ key: p.key, label: p.label, help: p.help })),
    { key: "other", label: "Other provider", help: "Your provider’s help pages list its IMAP and SMTP server names. Both must use SSL/TLS." }] : [];

const readsReplies = (key: MailboxKey) => key !== GMAIL_KEY || gmailReadsReplies();

async function mine(q: Queryable): Promise<(UserConnectionSummary & { key: MailboxKey }) | null> {
  const rows = (await listUserConnections(q)).filter((c) => isMailboxKey(c.providerKey) && c.status !== "disconnected");
  const pick = rows.find((c) => c.status === "active") ?? rows[0];
  return pick ? { ...pick, key: pick.providerKey as MailboxKey } : null;
}

/** Emails the signed-in person sent from their mailbox today. */
export async function sentToday(q: Queryable): Promise<number> {
  return (await q.query<{ n: number }>(`select count(*)::int n from integrations.mailbox_messages where user_id = app.current_user_id() and direction = 'out'
    and created_at >= date_trunc('day', now())`)).rows[0].n;
}

async function presetLabel(q: Queryable, c: { key: MailboxKey }): Promise<string> {
  if (c.key !== IMAP_SMTP_KEY) return LABEL[c.key];
  const p = (await q.query<{ external_account_id: string | null }>("select external_account_id from integrations.user_connections where user_id = app.current_user_id() and provider_key = $1",
    [IMAP_SMTP_KEY])).rows[0]?.external_account_id;
  return (p && presetOf(p)?.label) || "Email";
}

/** The signed-in person's mailbox for the connect card. No secret, ever. */
export async function myMailbox(q: Queryable): Promise<MyMailbox> {
  const choices = mailboxChoices();
  const c = await mine(q);
  const co = c ? null : await companySender(q);
  if (!choices.length && !c && !co?.ok && (!co || co.reason === "none")) return { state: "demo" };
  const presets = presetChoices(choices);
  if (!c && co?.ok) return { state: "connected", key: co.key, label: co.label, address: co.from, readsReplies: co.readsReplies, sentToday: await sentToday(q), choices, presets, viaCompany: true };
  if (!c) return { state: "not_connected", choices, presets, ...(co && !co.ok && co.reason !== "none" ? { company: { label: co.label!, reason: co.reason } } : {}) };
  return { state: c.status === "active" ? "connected" : "needs_reconnect", key: c.key, label: await presetLabel(q, c), address: c.accountLabel,
    readsReplies: readsReplies(c.key), sentToday: await sentToday(q), choices, presets };
}

// ---------- Connecting with an app password (IMAP/SMTP) ----------

const PasswordInput = z.object({
  preset: z.string().trim().max(40),
  address: z.string().trim().toLowerCase().max(254),
  username: z.string().trim().max(320).optional(),
  password: z.string().max(200),
  imapHost: z.string().trim().toLowerCase().max(253).optional(),
  smtpHost: z.string().trim().toLowerCase().max(253).optional(),
  smtpPort: z.coerce.number().int().optional(),
});
/** The answer to an app-password connect. A failure names the field to highlight, so the person knows what to fix. */
export type PasswordConnectResult = { ok: true; address: string } | { ok: false; field: "address" | "password" | "imapHost" | "smtpHost" | "preset" | null; error: string };

async function connectFailuresRecent(q: Queryable): Promise<number> {
  const r = (await q.query<{ connect_failures: number; connect_window_start: Date | null }>(`select connect_failures, connect_window_start from integrations.mailbox_state
    where user_id = app.current_user_id() and provider_key = $1`, [IMAP_SMTP_KEY])).rows[0];
  if (!r?.connect_window_start || Date.now() - +r.connect_window_start > CONNECT_WINDOW_MS) return 0;
  return r.connect_failures;
}
/** Counts a failed check in its own transaction, so the count survives the caller's rollback. */
async function countConnectFailure(actor: Actor): Promise<void> {
  await withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as "sales" }, (q) => q.query(`insert into integrations.mailbox_state(tenant_id, user_id, provider_key, connect_failures, connect_window_start)
    values ($1, $2, $3, 1, now()) on conflict (tenant_id, user_id, provider_key) do update set
      connect_failures = case when mailbox_state.connect_window_start is null or mailbox_state.connect_window_start < now() - make_interval(secs => $4) then 1 else mailbox_state.connect_failures + 1 end,
      connect_window_start = case when mailbox_state.connect_window_start is null or mailbox_state.connect_window_start < now() - make_interval(secs => $4) then now() else mailbox_state.connect_window_start end`,
    [actor.tenantId, actor.userId, IMAP_SMTP_KEY, CONNECT_WINDOW_MS / 1000]));
}

/**
 * Connects the signed-in person's IMAP/SMTP mailbox. The servers must be public names on the TLS ports; the sign-in is
 * checked against both servers before anything is saved; at most five failed checks per 15 minutes. The password is
 * stored encrypted and never shown again. Connecting replaces any other mailbox the person had (one per person).
 */
export async function connectWithPassword(q: Queryable, actor: Actor, input: z.input<typeof PasswordInput>): Promise<PasswordConnectResult> {
  assertCan(actor, "sales.workspace", { tenantId: actor.tenantId });
  const def = getAdapter(IMAP_SMTP_KEY);
  if (!def || !isSwitchedOn(def)) return { ok: false, field: null, error: "Connecting with an app password isn’t switched on yet." };
  const parsed = PasswordInput.safeParse(input);
  if (!parsed.success) return { ok: false, field: null, error: "Check the details and try again." };
  const p = parsed.data;
  if (!isAddress(p.address)) return { ok: false, field: "address", error: "Enter your full email address, like name@company.com." };
  if (!p.password.trim() || !/^[\x20-\x7e]+$/.test(p.password)) return { ok: false, field: "password", error: "Paste the app password your provider gave you (letters and numbers, no line breaks)." };
  const preset = p.preset === "other" ? null : presetOf(p.preset);
  if (p.preset !== "other" && !preset) return { ok: false, field: "preset", error: "Pick your email provider." };
  const imapHost = preset ? preset.imap : p.imapHost ?? "";
  const smtpHost = preset ? preset.smtp : p.smtpHost ?? "";
  const smtpPort = preset ? preset.smtpPort : p.smtpPort;
  if (!isSafeHost(imapHost)) return { ok: false, field: "imapHost", error: "Enter your provider’s IMAP server name, like imap.yourprovider.com." };
  if (!isSafeHost(smtpHost)) return { ok: false, field: "smtpHost", error: "Enter your provider’s SMTP server name, like smtp.yourprovider.com." };
  if (smtpPort !== 465 && smtpPort !== 587) return { ok: false, field: "smtpHost", error: "Use SMTP port 465 (SSL/TLS) or 587 (STARTTLS)." };
  const creds = Credentials.safeParse({ v: 1, preset: preset?.key ?? "other", address: p.address, username: p.username || p.address, password: p.password,
    imap: { host: imapHost, port: 993 }, smtp: { host: smtpHost, port: smtpPort } });
  if (!creds.success) return { ok: false, field: null, error: "Check the details and try again." };
  if ((await connectFailuresRecent(q)) >= CONNECT_TRIES) return { ok: false, field: null, error: "Too many tries. Wait 15 minutes, then check the app password and try again." };

  const token = JSON.stringify(creds.data);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 25_000);
  try {
    await unbound("mailbox", IMAP_SMTP_KEY)!.verify({ signal: ac.signal, token });
  } catch (e) {
    if (!(e instanceof ProviderError)) throw e;
    await countConnectFailure(actor);
    if (e.kind === "auth") return { ok: false, field: "password", error: "Your provider didn’t accept that address and app password. Use an app password, not your normal password, and check IMAP is turned on." };
    if (e.kind === "network" || e.kind === "timeout") return { ok: false, field: preset ? null : "imapHost", error: "We couldn’t reach your provider’s mail servers. Check the server names, or try again in a minute." };
    return { ok: false, field: preset ? null : "smtpHost", error: "Your provider’s mail server turned the connection down. It must allow SSL/TLS and app passwords." };
  } finally { clearTimeout(timer); }

  await saveUserConnection(q, actor, { providerKey: IMAP_SMTP_KEY, accountLabel: creds.data.address, accessToken: token, expiresAt: null,
    scopes: ["send", "read_replies"], externalAccountId: creds.data.preset });
  await onlyOneMailbox(q, actor, IMAP_SMTP_KEY);
  return { ok: true, address: creds.data.address };
}

/** One mailbox per person: connecting one disconnects any other, so replies never split across two. */
export async function onlyOneMailbox(q: Queryable, actor: Actor, keep: string): Promise<void> {
  for (const other of await listUserConnections(q))
    if (other.providerKey !== keep && isMailboxKey(other.providerKey) && other.status !== "disconnected") await disconnectUserConnection(q, actor, other.providerKey);
}

/** Disconnects the signed-in person's mailbox (any provider). Tokens and passwords are wiped, not just flagged. */
export async function disconnectMailbox(q: Queryable, actor: Actor): Promise<void> {
  assertCan(actor, "sales.workspace", { tenantId: actor.tenantId });
  for (const c of await listUserConnections(q))
    if (isMailboxKey(c.providerKey) && c.status !== "disconnected") await disconnectUserConnection(q, actor, c.providerKey);
}

// ---------- Sending ----------

/** A send the mailbox rules refused (limit reached, opted out, not verified). The message is safe to show. */
export class MailboxRefused extends Error {
  constructor(message: string) { super(message); this.name = "MailboxRefused"; }
}
/** One email to send through a person's own mailbox. */
export type SendInput = {
  to: string; subject: string; text: string; fromName: string;
  /** The sales module's lead this email is about (for the timeline), or null for a test email to oneself. */
  leadId: string | null;
  /** Reply inside an earlier thread of ours (from a previous send's threadKey). */
  threadKey?: string | null;
  listUnsubscribe?: string[];
};

/**
 * Sends one email from the signed-in person's own mailbox. The caller has already applied the business's rules; this
 * enforces the hard daily cap, records ids and a fingerprint (never the address or text), audits, and publishes
 * email.sent for the lead in the same transaction.
 */
export async function sendEmail(q: Queryable, actor: Actor, input: SendInput): Promise<{ threadKey: string; demo: boolean }> {
  assertCan(actor, "sales.workspace", { tenantId: actor.tenantId });
  if (!isAddress(input.to)) throw new MailboxRefused("That isn’t an email address we can send to.");
  const subject = input.subject.replace(/[\r\n]+/g, " ").trim().slice(0, 250);
  const text = input.text.slice(0, 20_000);
  if (!subject || !text.trim()) throw new MailboxRefused("Add a subject and a message.");
  const choices = mailboxChoices();
  const c = await mine(q);
  const co = c ? null : await companySender(q);
  const company = co?.ok ? co : null;
  const demo = !c && !company && !choices.length && (!co || (!co.ok && co.reason === "none"));
  if (!demo && !c && !company) throw new MailboxRefused(co && !co.ok && co.reason !== "none" ? COMPANY_REFUSAL[co.reason] : "Connect your mailbox first.");
  if (c && c.status !== "active") throw new MailboxRefused("Your mailbox sign-in stopped working. Connect it again.");
  if ((await sentToday(q)) >= HARD_DAILY_CAP) throw new MailboxRefused(`A mailbox can send at most ${HARD_DAILY_CAP} emails a day. Try again tomorrow.`);
  const key = demo ? "mock" : company ? company.key : c!.key;
  const from = demo ? "demo@example.com" : company ? company.from : c!.accountLabel;

  let reply: OutgoingEmail["reply"];
  let threadKey: string = randomUUID();
  if (input.threadKey) {
    const prev = (await q.query<{ message_id: string | null; provider_message_id: string | null; provider_thread_id: string | null }>(`select message_id, provider_message_id, provider_thread_id
      from integrations.mailbox_messages where user_id = app.current_user_id() and thread_key = $1 and provider_key = $2 order by created_at`, [input.threadKey, key])).rows;
    if (prev.length) {
      const ids = prev.map((r) => r.message_id).filter((x): x is string => !!x);
      const last = prev[prev.length - 1];
      reply = { providerMessageId: last.provider_message_id, providerThreadId: prev.find((r) => r.provider_thread_id)?.provider_thread_id ?? null,
        inReplyTo: ids[ids.length - 1] ?? "", references: ids.slice(0, -1) };
      threadKey = input.threadKey;
    }
  }
  const m: OutgoingEmail = { from, fromName: input.fromName, to: input.to.toLowerCase(), subject: reply && !/^re:/i.test(subject) ? `Re: ${subject}` : subject, text,
    messageId: newMessageId(from), reply, listUnsubscribe: input.listUnsubscribe };
  let sent;
  try {
    const token = company ? await withDeadline((signal) => companyToken(q, company.key, from, signal)) : undefined;
    sent = (await invoke(q, "mailbox", "send", [m], { only: key, payload: { op: "send" }, token })).value;
  } catch (e) {
    if (e instanceof ProviderError && e.kind === "auth" && company) { await companyRejected(q, company.key); throw new MailboxRefused(COMPANY_REFUSAL.not_active); }
    if (e instanceof ProviderError && e.kind === "auth") { await markUserConnectionRejected(q, key); throw new MailboxRefused("Your mailbox sign-in stopped working. Connect it again."); }
    if (e instanceof ProviderError && e.kind === "bad_request") throw new MailboxRefused("Your mail provider refused that email. Check the address, then try again.");
    if (e instanceof ProviderUnavailable || e instanceof ProviderError) throw new MailboxRefused("Your mail provider didn’t answer. Nothing was sent. Try again in a minute.");
    throw e;
  }
  const id = randomUUID();
  const row = (await q.query<{ id: string }>(`insert into integrations.mailbox_messages(id, tenant_id, user_id, provider_key, direction, lead_id, thread_key, message_id,
      provider_message_id, provider_thread_id, recipient_hash, snippet_ct) values ($8, app.current_tenant(), app.current_user_id(), $1, 'out', $2, $3, $4, $5, $6, $7, $9) returning id`,
    [key, input.leadId, threadKey, sent.messageId, sent.providerMessageId?.slice(0, 400) ?? null, sent.providerThreadId?.slice(0, 400) ?? null, hashSubject("email", m.to), id,
      sealSnippet(text, actor.tenantId!, id)])).rows[0];
  await audit(q, { action: "mailbox.email_sent", targetType: input.leadId ? "lead" : "mailbox_message", targetId: input.leadId ?? row.id,
    metadata: { providerKey: key, toDomain: m.to.slice(m.to.lastIndexOf("@") + 1), reply: !!reply, demo, viaCompany: !!company } });
  if (input.leadId) await publish(q, { type: "email.sent", payload: { leadId: input.leadId, step: null, source: "mailbox" } });
  return { threadKey, demo };
}

/** What a person is told when the company account can't send for them. */
const COMPANY_REFUSAL: Record<"not_active" | "off_domain" | "no_email" | "unverified", string> = {
  not_active: "Your company’s email connection isn’t working right now. Ask your owner to check it in Sales setup, or connect your own mailbox.",
  off_domain: "Your sign-in address isn’t on your company’s Google Workspace domain, so we can’t send as you. Connect your own mailbox instead.",
  no_email: "Your account has no email address to send from. Connect your own mailbox instead.",
  unverified: "Your sign-in email isn’t confirmed yet, so we can’t send as you. Use “Forgot password” on the sign-in page to get a link at that address, or connect your own mailbox.",
};
/** Runs a token fetch with its own 10-second deadline. */
async function withDeadline<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 10_000);
  try { return await fn(ac.signal); } finally { clearTimeout(timer); }
}

/** The signed-in person's latest mailbox thread with a lead, so a follow-up can go in the same conversation. */
export async function lastThreadFor(q: Queryable, leadId: string): Promise<{ threadKey: string; at: Date; replied: boolean } | null> {
  const r = (await q.query<{ thread_key: string; at: Date; replied: boolean }>(`select thread_key, max(created_at) at, bool_or(direction = 'in') replied from integrations.mailbox_messages
    where user_id = app.current_user_id() and lead_id = $1 group by thread_key order by max(created_at) desc limit 1`, [leadId])).rows[0];
  return r ? { threadKey: r.thread_key, at: r.at, replied: r.replied } : null;
}

// ---------- Message text for the Inbox ----------

/** Characters of each message kept for the Inbox (encrypted, own mailbox only, deleted with the row). */
export const SNIPPET_CHARS = 2000;
/** Encrypts the start of a message with the business's own key, bound to its row. Empty text stores nothing. */
function sealSnippet(text: string, tenantId: string, id: string): string | null {
  const t = text.replace(/\r\n/g, "\n").trim().slice(0, SNIPPET_CHARS);
  return t ? encryptForTenant(t, tenantId, `${id}:mail`) : null;
}
/** One message of a conversation in the signed-in person's own mailbox, decrypted. */
export type MailMessage = { id: string; leadId: string | null; threadKey: string; direction: "out" | "in"; at: Date; text: string; optOut: boolean };

/**
 * The signed-in person's own mailbox messages with these leads (newest first, at most 200), with the text decrypted.
 * Other people's mailboxes stay closed (row-level security); a message whose text can't be opened comes back empty.
 */
export async function mailboxMessages(q: Queryable, leadIds: string[]): Promise<MailMessage[]> {
  if (!leadIds.length) return [];
  const rows = (await q.query<{ id: string; tenant_id: string; lead_id: string | null; thread_key: string; direction: "out" | "in"; created_at: Date; snippet_ct: string | null; opt_out: boolean }>(
    `select id, tenant_id, lead_id, thread_key, direction, created_at, snippet_ct, opt_out from integrations.mailbox_messages
     where user_id = app.current_user_id() and lead_id = any($1::uuid[]) order by created_at desc limit 200`, [leadIds.slice(0, 500)])).rows;
  return rows.map((r) => {
    let text = "";
    if (r.snippet_ct) { try { text = decryptForTenant(r.snippet_ct, r.tenant_id, `${r.id}:mail`); } catch { text = ""; } }
    return { id: r.id, leadId: r.lead_id, threadKey: r.thread_key, direction: r.direction, at: r.created_at, text, optOut: r.opt_out };
  });
}

// ---------- Replies (scheduled) ----------

type ThreadRow = { thread_key: string; lead_id: string | null; message_ids: string[]; provider_thread_id: string | null; recipient_hash: string | null };

/**
 * Reads the signed-in person's replies to threads we started in the last 30 days, records each once and tells the
 * sales module. Runs inside that person's own business transaction (the scheduler opens it).
 */
export async function checkReplies(q: Queryable): Promise<{ replies: number; optOuts: number }> {
  const c = await mine(q);
  // No mailbox of their own: replies through the company account, where it reads them (Microsoft 365).
  const co = c ? null : await companySender(q);
  const company = co?.ok && co.readsReplies ? co : null;
  if (!company && (!c || c.status !== "active")) return { replies: 0, optOuts: 0 };
  const key = company ? company.key : c!.key;
  const threads = (await q.query<ThreadRow>(`select thread_key, (array_agg(lead_id order by created_at))[1] lead_id, array_remove(array_agg(message_id order by created_at), null) message_ids,
      (array_agg(provider_thread_id order by created_at) filter (where provider_thread_id is not null))[1] provider_thread_id, (array_agg(recipient_hash order by created_at))[1] recipient_hash
    from integrations.mailbox_messages where user_id = app.current_user_id() and provider_key = $1 and direction = 'out' and created_at > now() - make_interval(days => $2)
    group by thread_key order by max(created_at) desc limit 50`, [key, THREAD_WINDOW_DAYS])).rows;
  const state = (await q.query<{ replies_checked_at: Date | null }>("select replies_checked_at from integrations.mailbox_state where user_id = app.current_user_id() and provider_key = $1", [key])).rows[0];
  const markChecked = (err: string | null) => q.query(`insert into integrations.mailbox_state(tenant_id, user_id, provider_key, replies_checked_at, last_error) values (app.current_tenant(), app.current_user_id(), $1, now(), $2)
    on conflict (tenant_id, user_id, provider_key) do update set replies_checked_at = now(), last_error = excluded.last_error`, [key, err]);
  if (!threads.length) { await markChecked(null); return { replies: 0, optOuts: 0 }; }
  // Look back an hour past the last check so a message that arrived during the last run isn't missed (duplicates are ignored).
  const since = new Date(Math.max(Date.now() - 7 * 86_400_000, state?.replies_checked_at ? +state.replies_checked_at - 3600_000 : 0)).toISOString();
  const refs: MailThreadRef[] = threads.map((t) => ({ key: t.thread_key, providerThreadId: t.provider_thread_id, messageIds: t.message_ids }));
  let replies: IncomingReply[];
  try {
    const token = company ? await withDeadline((signal) => companyToken(q, company.key, company.from, signal)) : undefined;
    replies = (await invoke(q, "mailbox", "listReplies", [{ since, threads: refs }], { only: key, payload: { op: "replies" }, token })).value;
  } catch (e) {
    if (e instanceof Unsupported) { await markChecked(null); return { replies: 0, optOuts: 0 }; }
    if (e instanceof ProviderError && e.kind === "auth" && company) { await companyRejected(q, company.key); await markChecked("company access refused"); return { replies: 0, optOuts: 0 }; }
    if (e instanceof ProviderError && e.kind === "auth") { await markUserConnectionRejected(q, key); await markChecked("sign-in refused"); return { replies: 0, optOuts: 0 }; }
    if (e instanceof ProviderError || e instanceof ProviderUnavailable) { await markChecked("provider unavailable"); return { replies: 0, optOuts: 0 }; }
    throw e;
  }
  const byKey = new Map(threads.map((t) => [t.thread_key, t]));
  const tenantId = (await q.query<{ t: string | null }>("select app.current_tenant() t")).rows[0]?.t ?? null;
  let count = 0, optOuts = 0;
  for (const r of replies.slice(0, 200)) {
    const t = byKey.get(r.key);
    if (!t) continue;
    const fromHash = r.from ? hashSubject("email", r.from) : null;
    // Only the person we wrote to can opt themselves out by reply; a colleague's reply is still recorded as a reply.
    const optOut = !!r.from && fromHash === t.recipient_hash && isClearOptOut(r.snippet);
    const id = randomUUID();
    const ins = await q.query(`insert into integrations.mailbox_messages(id, tenant_id, user_id, provider_key, direction, lead_id, thread_key, message_id, provider_message_id, recipient_hash, opt_out, snippet_ct)
      values ($8, app.current_tenant(), app.current_user_id(), $1, 'in', $2, $3, $4, $5, $6, $7, $9) on conflict do nothing returning id`,
      [key, t.lead_id, t.thread_key, r.messageId, r.providerMessageId.slice(0, 400), fromHash, optOut, id, tenantId ? sealSnippet(r.snippet ?? "", tenantId, id) : null]);
    if (!ins.rowCount) continue;
    count++;
    if (t.lead_id) await publish(q, { type: "email.replied", payload: { leadId: t.lead_id, threadId: t.thread_key, source: "mailbox" } });
    if (optOut) {
      optOuts++;
      await recordOptOut(q, { email: r.from, note: "Asked to stop in a reply" });
      await audit(q, { action: "mailbox.reply_opt_out", targetType: t.lead_id ? "lead" : "mailbox_message", targetId: t.lead_id ?? ins.rows[0].id, metadata: { providerKey: key } });
      await publish(q, { type: "prospect.unsubscribed", payload: { leadId: t.lead_id, channel: stopsCalls(r.snippet ?? "") ? "call" : "email", source: "mailbox" } });
    }
  }
  await markChecked(null);
  return { replies: count, optOuts };
}

/**
 * People whose mailbox is due a reply check: an active mailbox of their own, or (no mailbox of their own) a business
 * whose Microsoft 365 company account is active; something sent in the last 30 days; not checked in 15 minutes.
 */
export async function dueForReplyCheck(limit = 50): Promise<{ tenantId: string; userId: string }[]> {
  return asPlatform(async (pq) => (await pq.query<{ tenant_id: string; user_id: string }>(`select tenant_id, user_id from (
      select c.tenant_id, c.user_id, s.replies_checked_at from integrations.user_connections c
      left join integrations.mailbox_state s on s.tenant_id = c.tenant_id and s.user_id = c.user_id and s.provider_key = c.provider_key
      where c.status = 'active' and c.provider_key = any($1::text[])
        and exists (select 1 from integrations.mailbox_messages m where m.tenant_id = c.tenant_id and m.user_id = c.user_id and m.provider_key = c.provider_key
          and m.direction = 'out' and m.created_at > now() - make_interval(days => $2))
        and (s.replies_checked_at is null or s.replies_checked_at < now() - make_interval(secs => $3))
      union
      select m.tenant_id, m.user_id, max(s.replies_checked_at) from integrations.mailbox_messages m
      join integrations.company_mail cm on cm.tenant_id = m.tenant_id and cm.provider_key = m.provider_key and cm.status = 'active'
      left join integrations.mailbox_state s on s.tenant_id = m.tenant_id and s.user_id = m.user_id and s.provider_key = m.provider_key
      where m.provider_key = $5 and m.direction = 'out' and m.created_at > now() - make_interval(days => $2)
        and not exists (select 1 from integrations.user_connections c where c.tenant_id = m.tenant_id and c.user_id = m.user_id and c.status = 'active' and c.provider_key = any($1::text[]))
      group by m.tenant_id, m.user_id
      having max(s.replies_checked_at) is null or max(s.replies_checked_at) < now() - make_interval(secs => $3)
    ) due order by replies_checked_at nulls first limit $4`, [MAILBOX_KEYS, THREAD_WINDOW_DAYS, REPLY_CHECK_MS / 1000, limit, MICROSOFT_365_MAIL_KEY])).rows.map((r) => ({ tenantId: r.tenant_id, userId: r.user_id })));
}

/** Scheduled: checks every due mailbox for replies (each in its own transaction) and deletes ids older than 180 days. */
export async function syncMailboxReplies(limit = 50): Promise<{ people: number; replies: number; optOuts: number; failed: number }> {
  const due = await dueForReplyCheck(limit);
  let replies = 0, optOuts = 0, failed = 0;
  for (const who of due) {
    try {
      const r = await withTenant({ tenantId: who.tenantId, userId: who.userId, role: "sales" }, (q) => checkReplies(q));
      replies += r.replies; optOuts += r.optOuts;
    } catch (e) { failed++; console.error(JSON.stringify({ level: "error", msg: "mailbox reply check failed", error: (e as Error).message.slice(0, 200) })); }
  }
  await asPlatform((pq) => pq.query("delete from integrations.mailbox_messages where created_at < now() - make_interval(days => $1)", [RETENTION_DAYS]));
  return { people: due.length, replies, optOuts, failed };
}

// ---------- The owner's view ----------

/** One person's mailbox as the owner's team view shows it. */
export type TeamMailbox = { userId: string; label: string; address: string; status: "active" | "needs_reconnect"; sentToday: number };

/** Owner: who on the team has a mailbox connected, whether it works, and how many emails went out today. No secrets. */
export async function teamMailboxes(q: Queryable, actor: Actor): Promise<TeamMailbox[]> {
  assertCan(actor, "team.manage", { tenantId: actor.tenantId });
  return (await q.query<{ user_id: string; provider_key: string; status: "active" | "needs_reconnect"; account_label: string; sent_today: number }>(
    "select * from integrations.mailbox_team_status()")).rows.map((r) => ({ userId: r.user_id, label: isMailboxKey(r.provider_key) ? LABEL[r.provider_key] : "Email",
    address: r.account_label, status: r.status, sentToday: r.sent_today }));
}
