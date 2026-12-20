/**
 * Gmail behind the mailbox contract, for a person's own Google account (developers.google.com/workspace/gmail/api,
 * scope classes read 2026-12-05). It signs in through the same Google OAuth app as the calendar.
 *
 * Scopes: openid + email (the address it sends from) and gmail.send, a *sensitive* scope (Google's free app review).
 * Reading replies needs a *restricted* scope (gmail.readonly). Restricted scopes need Google's yearly paid security
 * assessment (CASA) before the app may serve the public, so it stays off until GMAIL_READ_REPLIES=on (decision
 * 2026-12-05: Gmail sends only at first). With it off, listReplies says Unsupported and the reply job skips Gmail.
 *  - send         → POST /gmail/v1/users/me/messages/send {raw, threadId?}
 *  - listReplies  → GET  /gmail/v1/users/me/threads/{id}?format=metadata (only our own threads; never a search of the inbox)
 *  - verify       → GET  openidconnect.googleapis.com/v1/userinfo (gmail.send can't read the Gmail profile)
 */
import "server-only";
import { z } from "zod";
import { ProviderError } from "../errors";
import { Unsupported, type IncomingReply, type MailboxProvider } from "../ports";
import type { Http } from "./apollo";
import { call, defaultHttp, emailOrNull } from "./calendar-http";
import { buildMessage, cleanSnippet, fromAddress, messageIds } from "./mime";

/** Adapter key for a person's own Gmail. */
export const GMAIL_KEY = "Gmail";
/**
 * Gmail permission to send only. Asked for by itself so the app can't read a rep's mail unless reply reading is
 * switched on.
 */
export const GMAIL_SEND = "https://www.googleapis.com/auth/gmail.send";
/** Gmail permission to read mail, used only for finding replies. */
export const GMAIL_READ = "https://www.googleapis.com/auth/gmail.readonly";
/** Reading Gmail replies is switched on only after Google's security assessment passes. */
export const gmailReadsReplies = () => process.env.GMAIL_READ_REPLIES === "on";
/** The Google permissions asked for at sign-in. */
export const gmailScopes = () => ["openid", "email", GMAIL_SEND, ...(gmailReadsReplies() ? [GMAIL_READ] : [])];
/** The permissions a connection must have been granted to count as connected. */
export const gmailRequired = () => [GMAIL_SEND, ...(gmailReadsReplies() ? [GMAIL_READ] : [])];

const API = "https://gmail.googleapis.com/gmail/v1/users/me";
const USERINFO = "https://openidconnect.googleapis.com/v1/userinfo";
const need = (t?: string) => { if (!t) throw new ProviderError("auth", "No mailbox sign-in"); return t; };
const id = z.string().min(1).max(200).regex(/^[A-Za-z0-9_-]+$/);

const Header = z.object({ name: z.string().max(100), value: z.string().max(4000) }).passthrough();
const GMessage = z.object({
  id, threadId: id.optional(), labelIds: z.array(z.string().max(100)).max(100).default([]), snippet: z.string().max(2000).default(""),
  internalDate: z.coerce.number().optional(), payload: z.object({ headers: z.array(Header).max(200).default([]) }).passthrough().optional(),
}).passthrough();

/** The Gmail mailbox adapter: sends through the Gmail API as the rep, and finds replies when reading is allowed. */
export function gmail(d: { http?: Http }): MailboxProvider {
  const http = d.http ?? defaultHttp;
  const g = (url: string, r: Parameters<typeof call>[3], signal: AbortSignal) => call(http, "Gmail", url, r, signal);
  return {
    async send(m, o) {
      const raw = Buffer.from(buildMessage(m), "utf8").toString("base64url");
      const thread = m.reply?.providerThreadId && id.safeParse(m.reply.providerThreadId).success ? { threadId: m.reply.providerThreadId } : {};
      const r = z.object({ id, threadId: id.optional() }).passthrough().safeParse(await g(`${API}/messages/send`, { token: need(o.token), json: { raw, ...thread } }, o.signal));
      if (!r.success) throw new ProviderError("server", "Gmail sent an unreadable answer");
      return { providerMessageId: r.data.id, providerThreadId: r.data.threadId ?? null, messageId: m.messageId };
    },
    async listReplies(p, o) {
      if (!gmailReadsReplies()) throw new Unsupported("listReplies");
      const since = Date.parse(p.since);
      const out: IncomingReply[] = [];
      for (const t of p.threads.slice(0, 50)) {
        if (!t.providerThreadId || !id.safeParse(t.providerThreadId).success) continue;
        const raw = await g(`${API}/threads/${encodeURIComponent(t.providerThreadId)}?format=metadata&metadataHeaders=Message-ID&metadataHeaders=From&metadataHeaders=In-Reply-To`,
          { token: need(o.token), okMissing: true }, o.signal);
        if (raw === null) continue;
        const r = z.object({ messages: z.array(GMessage).max(500).default([]) }).passthrough().safeParse(raw);
        if (!r.success) throw new ProviderError("server", "Gmail sent an unreadable thread");
        for (const msg of r.data.messages) {
          if (msg.labelIds.includes("SENT") || msg.labelIds.includes("DRAFT")) continue;
          if (!msg.internalDate || msg.internalDate < since) continue;
          const h = (n: string) => msg.payload?.headers.find((x) => x.name.toLowerCase() === n)?.value;
          out.push({ key: t.key, providerMessageId: msg.id, messageId: messageIds(h("message-id"))[0] ?? null, from: fromAddress(h("from")),
            at: new Date(msg.internalDate).toISOString(), snippet: cleanSnippet(msg.snippet) });
        }
      }
      return out;
    },
    async verify(o) {
      const r = z.object({ email: z.unknown() }).passthrough().safeParse(await g(USERINFO, { token: need(o.token) }, o.signal));
      const address = r.success ? emailOrNull(r.data.email) : null;
      if (!address) throw new ProviderError("auth", "Gmail didn't say which address this is");
      return { address };
    },
  };
}
