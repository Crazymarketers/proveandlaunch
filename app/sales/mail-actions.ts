/**
 * Server actions for the signed-in person's own mailbox (Gmail, Outlook, or another provider with an app password) and
 * for emailing a lead from it. Each checks the sales workspace permission here; the sales module checks again, applies
 * the business's sending rules (opt-outs, do-not-contact, footer, daily limit) and audits in the same transaction.
 * Passwords go straight to the integrations module, are checked against the mail server, and are stored encrypted.
 * They are never logged and never sent back to the browser.
 */
"use server";
import { revalidatePath } from "next/cache";
import * as S from "@/products/launch/sales";
import { can } from "@/platform/identity/permissions";
import { requireActor, requestMeta } from "@/shared/security/request-context";

type Out = { ok: true; message: string } | { ok: false; error: string; field?: string };
const NOPE: Out = { ok: false, error: "Only salespeople and the owner can do this." };

async function act(fn: (a: Awaited<ReturnType<typeof requireActor>>, m: S.Meta) => Promise<S.Result<unknown>>): Promise<Out> {
  const a = await requireActor("business.read_own", { signIn: "/sign-in" });
  if (!can(a, "sales.workspace", { tenantId: a.tenantId })) return NOPE;
  const r = await fn(a, await requestMeta());
  revalidatePath("/sales", "layout");
  revalidatePath("/app/sales", "layout");
  return r.ok ? { ok: true, message: r.message } : r;
}

const str = (v: unknown, max: number) => String(v ?? "").slice(0, max);

/** Connects a mailbox with an app password (Yahoo, iCloud, Zoho, AOL, Fastmail, GMX or any other IMAP/SMTP provider). */
export async function connectMailbox(i: { preset: string; address: string; password: string; username?: string; imapHost?: string; smtpHost?: string; smtpPort?: string }) {
  return act((a, m) => S.connectMailbox(a, m, {
    preset: str(i?.preset, 40), address: str(i?.address, 254), password: str(i?.password, 200),
    username: i?.username ? str(i.username, 320) : undefined, imapHost: i?.imapHost ? str(i.imapHost, 253) : undefined,
    smtpHost: i?.smtpHost ? str(i.smtpHost, 253) : undefined, smtpPort: i?.smtpPort ? Number(i.smtpPort) : undefined,
  }));
}
/** Disconnects the person's own mailbox (the token is deleted here). */
export async function disconnectMailbox() { return act((a, m) => S.disconnectMailbox(a, m)); }
/** Sends a test email to the person's own address, to prove the mailbox works before emailing leads. */
export async function sendTestEmail() { return act((a, m) => S.sendTestEmail(a, m)); }
/** Emails a lead from the person's own mailbox. The server adds the footer and checks every rule first. */
export async function emailLead(i: { leadId: string; subject: string; body: string; asReply: boolean }) {
  return act((a, m) => S.sendLeadEmail(a, m, { leadId: str(i?.leadId, 64), subject: str(i?.subject, 400), body: str(i?.body, 20_000), asReply: i?.asReply === true }));
}
