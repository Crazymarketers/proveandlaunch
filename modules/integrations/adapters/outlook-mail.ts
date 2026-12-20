/**
 * Outlook / Microsoft 365 mail behind the mailbox contract, for a person's own Microsoft account, work or personal
 * (Microsoft Graph v1.0). It signs in through the same Entra app as the calendar.
 *
 * Delegated scopes: openid + email, offline_access, Mail.Send (send as themselves) and Mail.Read (read replies). Both
 * are user-consentable; no paid review. Outside our own Entra tenant, users may see an "unverified publisher" warning
 * until Microsoft's free publisher verification is done.
 *  - send        → POST /me/messages (a draft, so we learn its id, conversationId and Message-ID) then POST /me/messages/{id}/send.
 *                  A follow-up in a thread → POST /me/messages/{id}/createReply, PATCH the draft's text, then send.
 *                  Graph only accepts X- custom headers, so List-Unsubscribe isn't set here; the footer carries the opt-out.
 *  - listReplies → GET /me/mailFolders/inbox/messages filtered by received time, matched to our conversations only.
 *  - verify      → GET /me?$select=mail,userPrincipalName
 *
 * Company mode (appOnly, the business's Microsoft 365 connected once by its admin, company-mail.ts): the same calls on
 * /users/{address} with an app-only token (application permissions Mail.Send + Mail.Read). The token handed in is
 * JSON {v:1, accessToken, user}; a message is only ever sent from that same address, so one person's send can never go
 * out as a colleague.
 */
import "server-only";
import { z } from "zod";
import { ProviderError } from "../errors";
import type { IncomingReply, MailboxProvider, OutgoingEmail } from "../ports";
import type { Http } from "./apollo";
import { call, defaultHttp, emailOrNull, iso } from "./calendar-http";
import { cleanSnippet, isMessageId } from "./mime";

/** Adapter key for a person's own Outlook / Microsoft 365 mail. */
export const OUTLOOK_KEY = "Outlook";
/** The Microsoft permissions asked for: send, and read for finding replies. */
export const OUTLOOK_SCOPES = ["openid", "email", "offline_access", "https://graph.microsoft.com/Mail.Send", "https://graph.microsoft.com/Mail.Read"];
/** The permissions a connection must have been granted to count as connected. */
export const OUTLOOK_REQUIRED = ["Mail.Send", "Mail.Read"];

const GRAPH = "https://graph.microsoft.com/v1.0";
const need = (t?: string) => { if (!t) throw new ProviderError("auth", "No mailbox sign-in"); return t; };
const gid = z.string().min(1).max(400).regex(/^[A-Za-z0-9=_+/-]+$/);
const Draft = z.object({ id: gid, conversationId: gid.nullish(), internetMessageId: z.string().max(400).nullish() }).passthrough();

const recipient = (address: string) => ({ emailAddress: { address } });
const text = (m: OutgoingEmail) => ({ contentType: "Text", content: m.text });

/** What the company account hands this adapter for one person: an app-only token and the one mailbox it may act on. */
export const AppOnlyToken = z.object({ v: z.literal(1), accessToken: z.string().min(1).max(20_000), user: z.string().email().max(320) }).strict();
/** Packs an app-only token for one mailbox (company-mail.ts). */
export const appOnlyToken = (accessToken: string, user: string) => JSON.stringify({ v: 1, accessToken, user: user.toLowerCase() });

/**
 * The Outlook mailbox adapter (Microsoft Graph). appOnly is the company connection that sends as each person after
 * the admin's consent.
 */
export function outlookMail(d: { http?: Http; appOnly?: boolean }): MailboxProvider {
  const http = d.http ?? defaultHttp;
  const g = (url: string, r: Parameters<typeof call>[3], signal: AbortSignal) => call(http, "Microsoft", url, r, signal);
  /** The token and the mailbox path: /me for a person's own sign-in, /users/{address} for the company account. */
  const who = (t?: string): { token: string; me: string; user: string | null } => {
    const raw = need(t);
    if (!d.appOnly) return { token: raw, me: `${GRAPH}/me`, user: null };
    let c;
    try { c = AppOnlyToken.safeParse(JSON.parse(raw)); } catch { c = null; }
    if (!c?.success) throw new ProviderError("auth", "No company mailbox token");
    return { token: c.data.accessToken, me: `${GRAPH}/users/${encodeURIComponent(c.data.user)}`, user: c.data.user };
  };
  return {
    async send(m, o) {
      const { token, me, user } = who(o.token);
      if (user && m.from.toLowerCase() !== user) throw new ProviderError("bad_request", "A company send must come from the person's own address");
      let raw: unknown;
      const replyTo = m.reply?.providerMessageId && gid.safeParse(m.reply.providerMessageId).success ? m.reply.providerMessageId : null;
      if (replyTo) {
        raw = await g(`${me}/messages/${encodeURIComponent(replyTo)}/createReply`, { token, json: {} }, o.signal);
        const draft = Draft.safeParse(raw);
        if (!draft.success) throw new ProviderError("server", "Microsoft sent an unreadable draft");
        // The reply draft quotes the earlier message; replace it with our text and send only to the prospect.
        await g(`${me}/messages/${encodeURIComponent(draft.data.id)}`, { method: "PATCH", token, json: { body: text(m), toRecipients: [recipient(m.to)], ccRecipients: [], bccRecipients: [] } }, o.signal);
      } else {
        raw = await g(`${me}/messages`, { token, json: { subject: m.subject.slice(0, 250), body: text(m), toRecipients: [recipient(m.to)] } }, o.signal);
      }
      const draft = Draft.safeParse(raw);
      if (!draft.success) throw new ProviderError("server", "Microsoft sent an unreadable draft");
      await g(`${me}/messages/${encodeURIComponent(draft.data.id)}/send`, { token, json: {} }, o.signal);
      const mid = draft.data.internetMessageId && isMessageId(draft.data.internetMessageId) ? draft.data.internetMessageId : m.messageId;
      return { providerMessageId: draft.data.id, providerThreadId: draft.data.conversationId ?? null, messageId: mid };
    },
    async listReplies(p, o) {
      const { token, me } = who(o.token);
      const byConversation = new Map(p.threads.filter((t) => t.providerThreadId).map((t) => [t.providerThreadId!, t.key]));
      if (!byConversation.size) return [];
      const since = new Date(p.since).toISOString();
      // Spaces as %20 (Graph's OData parser doesn't treat "+" as a space).
      const q = Object.entries({ $filter: `receivedDateTime ge ${since}`, $select: "id,internetMessageId,conversationId,from,receivedDateTime,bodyPreview",
        $orderby: "receivedDateTime desc", $top: "100" }).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
      const r = z.object({ value: z.array(z.object({
        id: gid, internetMessageId: z.string().max(400).nullish(), conversationId: gid.nullish(), receivedDateTime: iso,
        bodyPreview: z.string().max(2000).nullish(), from: z.object({ emailAddress: z.object({ address: z.unknown() }).passthrough() }).passthrough().nullish(),
      }).passthrough()).max(100).default([]) }).passthrough().safeParse(await g(`${me}/mailFolders/inbox/messages?${q}`, { token }, o.signal));
      if (!r.success) throw new ProviderError("server", "Microsoft sent an unreadable message list");
      const out: IncomingReply[] = [];
      for (const msg of r.data.value) {
        const key = msg.conversationId ? byConversation.get(msg.conversationId) : undefined;
        if (!key) continue;
        out.push({ key, providerMessageId: msg.id, messageId: msg.internetMessageId && isMessageId(msg.internetMessageId) ? msg.internetMessageId : null,
          from: emailOrNull(msg.from?.emailAddress.address), at: msg.receivedDateTime, snippet: cleanSnippet(msg.bodyPreview ?? "") });
      }
      return out;
    },
    async verify(o) {
      const { token, me } = who(o.token);
      const r = z.object({ mail: z.unknown(), userPrincipalName: z.unknown() }).passthrough().safeParse(await g(`${me}?$select=mail,userPrincipalName`, { token }, o.signal));
      const address = r.success ? emailOrNull(r.data.mail) ?? emailOrNull(r.data.userPrincipalName) : null;
      if (!address) throw new ProviderError("auth", "Microsoft didn't say which address this is");
      return { address };
    },
  };
}
