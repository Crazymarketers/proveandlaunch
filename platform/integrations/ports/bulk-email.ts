/**
 * The bulk email contract (BetaSMS spec phase 5b, email newsletters): send one marketing email from a business's
 * approved address and say whether the provider took it. One contract so any number of bulk email providers can carry
 * newsletters, in a failover order (owner's rule, 20 Dec 2026: every capability supports multiple providers).
 * Separate from mailbox.ts (a person's own one-to-one mail) and from platform email (Resend), which is never used for
 * campaigns (Marketing rule 6).
 */

import type { CallOpts, Metered } from "./common";
import type { Sync } from "./data";

/** One newsletter email, already guarded by the caller (opt-outs, approved sender, postal address, unsubscribe link). */
export type BulkEmail = {
  /** The approved From address and name. */
  from: string;
  fromName: string;
  replyTo: string | null;
  to: string;
  subject: string;
  /** Rendered and escaped by products/messaging/messaging/newsletter-render.ts: never text a business wrote as raw HTML. */
  html: string;
  text: string;
  /** Ours, so a retried request never sends twice. */
  ref: string;
  /** One-click unsubscribe (RFC 8058): the https target for List-Unsubscribe and List-Unsubscribe-Post. Required. */
  listUnsubscribe: string;
};

/** A bulk email provider. */
export interface BulkEmailProvider {
  /** Sends one email; returns the provider's id for it. Must be idempotent on email.ref. */
  sendEmail(email: BulkEmail, o: CallOpts): Promise<Metered<{ providerRef: string }>>;
  /** Checks access without spending anything. */
  sync(o: CallOpts): Promise<Sync>;
}
