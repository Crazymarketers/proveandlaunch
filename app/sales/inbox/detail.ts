/**
 * Server helper for the Inbox pages (3.7 and 3.8): everything the screens show about one reply, read through the sales
 * and ai modules (no SQL here). Permissions are checked by those modules on the server.
 */

import "server-only";
import * as S from "@/products/launch/sales";
import * as AP from "@/platform/ai/autopilot";
import type { Actor } from "@/platform/identity/permissions";
import { ago } from "@/shared/format";

/** A suggested next step for a reply: a one-click action, a link, or a note that it's already handled. */
export type ReplyAction = { label: string; kind: "tag" | "task" | "link" | "optout" | "done"; outcome?: S.Outcome; inDays?: number; href?: string };

/** One reply, ready for the Inbox screens. */
export type ReplySel = {
  id: number; leadId: string; name: string; title: string; company: string; owner: string; mine: boolean; when: string; done: boolean;
  kind: string; kindTag: string; why: string; facts: string[]; text: string | null; textNote: string | null; source: "mailbox" | "sequence" | "demo";
  messages: { from: string; when: string; text: string; out: boolean }[];
  canReply: boolean; blocked: string | null; asReply: boolean; draft: { id: string; subject: string; body: string } | null;
  seq: string; smsConsent: boolean; stage: string; actions: ReplyAction[];
};

function actionsFor(i: S.InboxItem): ReplyAction[] {
  const task: ReplyAction = { label: "Create task: answer within 1 hour", kind: "task", inDays: 0 };
  switch (i.kind) {
    case "interested": return [{ label: "Tag outcome: Interested", kind: "tag", outcome: "interested" }, task];
    case "meeting": return [{ label: "Book the meeting on the lead", kind: "link", href: `/sales/leads/${i.leadId}#meetings` }, { label: "Tag outcome: Interested", kind: "tag", outcome: "interested" }];
    // A plain "not interested" says nothing about price, so only a reply that talks about money suggests that tag.
    case "objection": return [task, i.facts.includes("Talks about price or budget") || /expensive|afford/i.test(i.text ?? "") ? { label: "Tag outcome: Too expensive", kind: "tag", outcome: "too_expensive" }
      : { label: "Tag outcome: Wrong fit", kind: "tag", outcome: "wrong_fit" }];
    case "notnow": return [{ label: "Tag outcome: Not now", kind: "tag", outcome: "not_now" }, { label: "Remind me in 3 months", kind: "task", inDays: 90 }];
    case "referral": return [{ label: "Open the lead to add the person they named", kind: "link", href: `/sales/leads/${i.leadId}` }, task];
    case "ooo": return [{ label: "Remind me in a week", kind: "task", inDays: 7 }];
    case "unsub": return [i.optedOut ? { label: "On the do-not-contact list", kind: "done" } : { label: "Add them to the do-not-contact list", kind: "optout" }];
    case "bounce": return [{ label: "On the do-not-contact list", kind: "done" }];
    default: return [task];
  }
}

/** Builds the detail for one Inbox item: the conversation, whether a reply can be sent, a waiting AI draft and the sequence. */
export async function replyDetail(actor: Actor, i: S.InboxItem): Promise<ReplySel> {
  const [th, panel, queue, seq] = await Promise.all([
    S.inboxThread(actor, i.id).catch(() => null), S.emailPanel(actor, i.leadId).catch(() => null), AP.queue(actor).catch(() => null), S.sequencePanel(actor, i.leadId).catch(() => null),
  ]);
  const p = panel?.ok ? panel.data : null;
  const q = queue?.ok ? queue.data.find((x) => x.leadId === i.leadId && (x.kind === "reply" || x.kind === "follow_up")) : null;
  const sp = seq?.ok ? seq.data : null;
  const en = sp?.enrolments[0];
  return {
    id: i.id, leadId: i.leadId, name: i.name, title: i.title, company: i.company, owner: i.ownerName, mine: i.ownerName === "You", when: ago(i.at), done: i.done,
    kind: S.REPLY_KIND[i.kind].label, kindTag: S.REPLY_KIND[i.kind].tag, why: S.REPLY_KIND[i.kind].why, facts: i.facts, text: i.text, textNote: i.textNote, source: i.source,
    messages: (th?.ok && th.data ? th.data.messages : []).map((m) => ({ from: m.from, when: ago(m.at), text: m.text, out: m.out })),
    canReply: !!p && !p.blocked && !p.needsFooter && i.kind !== "unsub" && i.kind !== "bounce",
    blocked: i.kind === "unsub" && !i.optedOut ? "They asked not to be contacted. Add them to the do-not-contact list."
      : i.kind === "unsub" || i.kind === "bounce" ? "They’re on the do-not-contact list, so no reply goes out." : !p ? "Only the lead’s owner (or the business owner) can reply."
      : p.needsFooter ? (actor.role === "owner" ? "Add your compliance footer in Sales setup → Email & deliverability before emails go out." : "Your owner needs to add a compliance footer in Sales setup before emails go out.") : p.blocked,
    asReply: !!p?.thread, draft: q ? { id: q.id, subject: q.subject, body: q.body } : null,
    seq: en ? `${en.label}` : sp?.unreachable ? "The sequence service didn’t answer just now." : "Not in a sequence.",
    smsConsent: i.smsConsent, stage: S.STAGE_LABEL[i.stage], actions: actionsFor(i),
  };
}
