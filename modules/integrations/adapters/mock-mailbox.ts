import { randomUUID } from "node:crypto";
import type { MailboxProvider, OutgoingEmail } from "../ports";

/**
 * The demo mailbox: answers when no live mailbox adapter is switched on, so the app runs with no keys. Nothing is sent
 * and nothing leaves the server; tests can read what would have gone out and add a reply as if the prospect answered.
 */
const sent: OutgoingEmail[] = [];
const replies: { key: string; snippet: string; from: string; at: string }[] = [];

/** For tests: what the demo mailbox was asked to send. */
export const demoSent = () => [...sent];
/** For tests: a reply arriving in one of our threads. */
export function demoReply(r: { key: string; snippet: string; from: string; at?: string }) { replies.push({ ...r, at: r.at ?? new Date().toISOString() }); }
/** Tests only: empties the demo mailbox. */
export function demoMailboxReset() { sent.length = 0; replies.length = 0; }

/**
 * The demo mailbox: keeps sent emails in memory and sends nothing, so demo accounts and tests never email a real
 * person.
 */
export const mockMailbox: MailboxProvider = {
  async send(m) {
    sent.push(m);
    return { providerMessageId: `demo-${randomUUID()}`, providerThreadId: m.reply?.providerThreadId ?? `demo-thread-${randomUUID()}`, messageId: m.messageId };
  },
  async listReplies({ since, threads }) {
    const keys = new Set(threads.map((t) => t.key));
    return replies.filter((r) => keys.has(r.key) && r.at >= since).map((r, i) => ({ key: r.key, providerMessageId: `demo-reply-${r.key}-${i}-${r.at}`, messageId: null, from: r.from, at: r.at, snippet: r.snippet }));
  },
  async verify() { return { address: "demo@example.com" }; },
};
