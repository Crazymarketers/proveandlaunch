import "server-only";
import { randomUUID } from "node:crypto";
import { isTemplate, render, type Rendered, type TemplateData, type TemplateKey } from "./templates";

/**
 * Platform email: account access, security notices and billing receipts, behind one small port. Callers name a
 * template and its values (templates.ts); there is no way to send free text, so this can't become a channel to
 * prospects. Sales email goes through each business's own sequencer, never here.
 *
 * Where it goes:
 *  - a transport set with setMailTransport (tests);
 *  - the platform email provider, when MAIL_FLAG is "live" (modules/integrations/mail.ts: job, retries, breaker, log);
 *  - otherwise, outside production, kept in memory and printed (development);
 *  - in production with nothing set up, refused: we never pretend an email was sent.
 */
export { type TemplateKey, type TemplateData } from "./templates";

/** The env flag that switches the platform email provider on. Matches the adapter's flag in the integrations catalog. */
export const MAIL_FLAG = "RESEND_ADAPTER";

/** A request to send one platform email: the recipient, a template key and that template's values. */
export type MailRequest = { [K in TemplateKey]: {
  to: string; template: K; data: TemplateData[K];
  /** The business it's about, if any (for the delivery log). */
  tenantId?: string | null;
  /** Stable for one logical email (for example "receipt:<invoice>"), so a retry never sends it twice. */
  key?: string;
} }[TemplateKey];
/** A rendered email ready for a transport, with a key that makes delivery idempotent. */
export type Mail = Rendered & { to: string; template: TemplateKey; tenantId: string | null; key: string };
/** Something that delivers a rendered email (the provider, or a test spy). */
export type MailTransport = (m: Mail) => Promise<void>;

const sent: Mail[] = [];
let transport: MailTransport | null = null;

/** Tests register a transport here; null goes back to the normal route. */
export function setMailTransport(t: MailTransport | null) { transport = t; }

const providerOn = () => process.env[MAIL_FLAG] === "live";

/** Whether sendMail can deliver: a transport or the provider is set up, or this isn't production (kept in memory). */
export function mailConfigured(): boolean { return transport !== null || providerOn() || process.env.NODE_ENV !== "production"; }

/** Thrown in production when no email provider is switched on, so nobody is told an email was sent when it wasn't. */
export class MailNotConfiguredError extends Error {
  constructor() { super("Email sending isn't set up yet"); }
}

const ADDRESS = /^[^\s@,;<>"]{1,64}@[^\s@,;<>"]{1,255}\.[^\s@,;<>"]{2,}$/;
const KEY = /^[A-Za-z0-9:_.-]{1,200}$/;

/**
 * Renders a template and delivers it through the configured route. Validates the address first; refuses unknown
 * templates.
 */
export async function sendMail(r: MailRequest): Promise<void> {
  if (!isTemplate(r.template)) throw new Error("Unknown email template");
  const to = r.to.trim();
  if (to.length > 320 || !ADDRESS.test(to)) throw new Error("That email address doesn't look right");
  if (r.key !== undefined && !KEY.test(r.key)) throw new Error("A mail key is up to 200 letters, digits and : _ . -");
  const m: Mail = { ...render(r.template, r.data as never), to, template: r.template, tenantId: r.tenantId ?? null, key: r.key ?? `${r.template}:${randomUUID()}` };
  if (transport) return transport(m);
  if (providerOn()) {
    // Loaded on first use so this shared file doesn't pull the integrations module in at start-up.
    const { sendPlatformMail } = await import("@/modules/integrations");
    return sendPlatformMail(m);
  }
  if (process.env.NODE_ENV === "production") throw new MailNotConfiguredError();
  sent.push(m);
  if (sent.length > 200) sent.shift();
  // The body can hold a sign-in code or link, so it's only printed outside production.
  if (process.env.NODE_ENV !== "test") console.info(`[mail] to=${m.to} template=${m.template} subject="${m.subject}"\n${m.text}`);
}

/** Messages kept by the development transport, newest last. For tests and local runs only. */
export function sentMail(): readonly Mail[] { return sent; }
/** The last email kept in memory for an address (development and tests only). */
export function lastMailTo(to: string): Mail | undefined { return [...sent].reverse().find((m) => m.to.toLowerCase() === to.toLowerCase()); }
