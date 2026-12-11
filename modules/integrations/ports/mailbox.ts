import type { CallOpts } from "./common";

/**
 * A person's own mailbox (Gmail, Outlook / Microsoft 365, or any IMAP/SMTP provider), used to send one-to-one outreach
 * from their own address and to read replies to the emails we sent. Nothing else in the inbox is ever read or kept.
 */

/** One plain-text email, already guarded by the caller (opt-outs, footer, daily cap). */
export type OutgoingEmail = {
  /** The connected mailbox's own address. */
  from: string;
  /** The sender's display name ("Dana Reyes"). */
  fromName: string;
  to: string;
  subject: string;
  /** Plain text, footer included. HTML is never sent. */
  text: string;
  /** Our RFC 5322 Message-ID, "<random@sender-domain>". Providers that assign their own report it back. */
  messageId: string;
  /** Replying inside an earlier thread: the provider's id of the message we answer, and the RFC ids for the headers. */
  reply?: { providerMessageId: string | null; providerThreadId: string | null; inReplyTo: string; references: string[] };
  /** One-click unsubscribe (RFC 8058): https or mailto targets for List-Unsubscribe. Providers that can't set it skip it. */
  listUnsubscribe?: string[];
};

/** What a mailbox provider returns after sending: its own ids, so replies can be matched to the email. */
export type SentEmail = {
  /** The provider's own id for the sent message (Gmail id, Graph id), or null for SMTP. */
  providerMessageId: string | null;
  /** The provider's conversation (Gmail thread id, Graph conversationId), or null when it has none (SMTP). */
  providerThreadId: string | null;
  /** The Message-ID header the message really went out with (Graph assigns its own). */
  messageId: string;
};

/** A thread we started, so the adapter can find replies to it and nothing else. `key` is ours and comes back on each reply. */
export type MailThreadRef = { key: string; providerThreadId: string | null; messageIds: string[] };

/** A reply in one of our threads. `snippet` is cleaned, short plain text, used to spot a clear "stop"; its first 2,000 characters are kept encrypted for the Inbox. */
export type IncomingReply = {
  key: string;
  providerMessageId: string;
  messageId: string | null;
  from: string | null;
  at: string;
  snippet: string;
};

/**
 * The contract every mailbox provider (Gmail, Outlook, IMAP/SMTP, company mail, demo) meets: send, find replies,
 * verify.
 */
export interface MailboxProvider {
  send(m: OutgoingEmail, o: CallOpts): Promise<SentEmail>;
  /** Replies received since `since` in the given threads only. */
  listReplies(p: { since: string; threads: MailThreadRef[] }, o: CallOpts): Promise<IncomingReply[]>;
  /** Checks the sign-in works (an app password before it's saved, or a health check) and returns the mailbox's address. */
  verify(o: CallOpts): Promise<{ address: string }>;
}
