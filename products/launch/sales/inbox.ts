/**
 * The Inbox (handoff screens 3.7 and 3.8): replies to the business's emails, sorted by what they need.
 *
 * Where a reply comes from:
 * - Every reply lands on the lead's timeline as a system activity ("Replied…", from the mailbox reply job or the email
 *   sequence partner). That activity is the Inbox item, so the Inbox and the timeline never disagree.
 * - The words of a reply are shown only to the person whose mailbox received it: the integrations module keeps the
 *   first 2,000 characters encrypted, and its row-level security opens a mailbox to its owner only. The business owner
 *   sees their team's replies (who, when, which lead) and reads the text in the rep's own Inbox.
 * - Gmail replies arrive only once Google's review allows reading them; until then a Gmail mailbox only sends.
 *
 * Sorting is rule-based (classifyReply): plain phrases, no model, the same for everyone. Nothing is sent from here
 * without a person pressing Send.
 */

import "server-only";
import { z } from "zod";
import type { Actor } from "@/platform/identity";
import { myMailbox, type MailMessage } from "@/platform/integrations";
import { optedOutPeople } from "@/platform/privacy";
import { log, ok, refuse, run, writable, type Ctx, type Meta, type Result } from "./common";
import * as R from "./repo";
import { teamSellers } from "./workspace";

/** What a reply is about. "other" is a reply we couldn't sort, so a person reads it. */
export type ReplyKind = "interested" | "meeting" | "question" | "objection" | "notnow" | "referral" | "ooo" | "unsub" | "bounce" | "other";
/** The label and tag style for each kind (the design's classification tags). */
export const REPLY_KIND: Record<ReplyKind, { label: string; tag: string; why: string }> = {
  interested: { label: "Interested", tag: "tag lime", why: "Says they’re interested or asks for the next step." },
  meeting: { label: "Meeting request", tag: "tag lime", why: "Suggests a day or time to talk." },
  question: { label: "Question", tag: "tag", why: "Asks something a person should answer." },
  objection: { label: "Objection", tag: "tag", why: "Raises a concern about price, fit or a past experience." },
  notnow: { label: "Not now", tag: "tag ghost", why: "Asks to come back later." },
  referral: { label: "Referral", tag: "tag syn", why: "Points you to someone else." },
  ooo: { label: "Out of office", tag: "tag ghost", why: "An automatic away message." },
  unsub: { label: "Unsubscribe", tag: "tag alert", why: "Asked not to be contacted." },
  bounce: { label: "Bounced", tag: "tag alert", why: "The email didn’t arrive. The address is on the do-not-contact list." },
  other: { label: "Reply", tag: "tag", why: "We couldn’t sort this one, so a person should read it." },
};

/** Inbox tabs, in the design's order. */
export type InboxTab = "need" | "interested" | "questions" | "referral" | "ooo" | "optout" | "handled" | "all";
/** The inbox tabs, in the order drawn. Opt-outs and bounces get their own tab so nobody misses one. */
export const INBOX_TABS: [InboxTab, string][] = [["need", "Needs a person"], ["interested", "Interested"], ["questions", "Questions & objections"], ["referral", "Referrals"],
  ["ooo", "Out of office"], ["optout", "Opt-outs & bounces"], ["handled", "Handled"], ["all", "All"]];

const has = (re: RegExp, s: string) => re.test(s);

/**
 * A stop request in any words or channel. "Don't call me on Tuesday" is about the time, not the calls, so a phone verb
 * followed by a time doesn't count; writing verbs have no such exception ("do not contact me in the future").
 */
const STOP = new RegExp([
  "unsubscribe", "(remove|take) (me|us) (off|from)", "remove me", "^stop\\b",
  "stop (emailing|contacting|sending|messaging|calling|texting|phoning|ringing)", "(?<!(we|i|they) )stop (the |these |your |all )?(emails|calls|texts|messages)",
  "(do not|don't|dont|never) (email|contact|message|text)\\b",
  "(do not|don't|dont|never) (call|phone|ring)\\b(?!( me| us)? (on (mon|tues|wednes|thurs|fri|satur|sun)|(at|before|after|until|between) \\d|today|tomorrow|this (morning|afternoon|evening|week)|next (week|month)))",
].join("|"));
/**
 * Turning the offer down. The word "not" (or "no longer", "don't") must stand within three words of what it turns
 * down, and never across "but": "not sure yet but interested" is interest.
 */
const DECLINED = /\b(not|no longer|never|isn't|aren't|don't|doesn't|won't)( (?!but\b|only\b|worry\b)[\w']+){0,4} (interested|keen|sound good|look good)|\bno interest\b|\bno,? thank(s| you)\b(?! for)|\bpass on (this|it)\b|\bnot for (us|me)\b/;
const LATER = /not (interested )?(right )?now|not interested at the moment|maybe later|next quarter|next year|circle back|not the right time|reach out (again )?in|check back/;

/**
 * Sorts a reply by plain phrases, most decisive first: a bounce, a stop request, an away message, a referral, a "no",
 * a time to meet, a concern, "later", interest, then any question. A "no" comes before a time to meet and before
 * interest because it uses the same words ("not interested in a call next week"). Returns the kind and short facts.
 */
export function classifyReply(text: string): { kind: ReplyKind; facts: string[] } {
  const t = text.replace(/\s+/g, " ").trim();
  const l = t.toLowerCase().replace(/[’‘]/g, "'"); // phones type curly apostrophes
  const facts: string[] = [];
  const questions = t.split(/(?<=[?.!])\s+/).filter((x) => x.includes("?")).slice(0, 3);
  for (const q of questions) facts.push(`Asked: ${q.slice(0, 140)}`);
  if (/\$\s?\d|\bprice|\bpricing|\bcost|\bbudget|\bper month|\bquote/.test(l)) facts.push("Talks about price or budget");
  let kind: ReplyKind = "other";
  if (!t) kind = "other";
  else if (has(/delivery (has )?failed|undeliverable|address not found|mailbox (unavailable|not found)|could not be delivered|recipient rejected/, l)) kind = "bounce";
  else if (has(STOP, l)) kind = "unsub";
  else if (has(/out of (the )?office|on (annual |parental )?leave|on vacation|on holiday|away until|limited access to (my )?email|automatic reply|auto-?reply/, l)) kind = "ooo";
  else if (has(/(should|could) (also )?(loop in|talk to|reach out to|speak (to|with)|contact)|the right person|better person|is the person (to|for)|cc'?ing|i'?ve copied|copying in|forwarding (this|you) to|handles (this|that)/, l)) kind = "referral";
  else if (has(DECLINED, l)) kind = has(LATER, l) ? "notnow" : "objection";
  else if (has(/\b(meet|meeting|call|chat|demo|talk)\b/, l) && has(/monday|tuesday|wednesday|thursday|friday|next week|tomorrow|\b\d{1,2}(:\d{2})?\s?(am|pm)\b|works for me|free on|available on/, l)) kind = "meeting";
  else if (has(/too expensive|out of (our )?budget|no budget|not a (fit|priority)|already (have|use|work with)|went badly|not keen|concerned|worried|not convinced/, l)) kind = "objection";
  else if (has(LATER, l)) kind = "notnow";
  else if (has(/interested|sounds good|timing is (actually )?good|tell me more|send (me |over )?(the )?(pricing|details|more|info)|keen to|let'?s (talk|do it|chat)|looks good|happy to (chat|talk)/, l)) kind = "interested";
  else if (questions.length) kind = "question";
  if (kind === "interested" || kind === "meeting") facts.push(`Buying signal: “${t.slice(0, 80)}${t.length > 80 ? "…" : ""}”`);
  return { kind, facts: facts.slice(0, 4) };
}

/**
 * Which tabs a reply belongs to. A stop request nobody has recorded yet (`optedOut` false) still needs a person: the
 * mailbox job records only a clear, short "stop" by itself, so a longer one waits for someone to confirm it.
 */
export function tabsFor(kind: ReplyKind, done: boolean, optedOut = true): InboxTab[] {
  const tabs: InboxTab[] = ["all"];
  if (done) tabs.push("handled");
  else if (kind !== "ooo" && kind !== "bounce" && (kind !== "unsub" || !optedOut)) tabs.push("need");
  if (kind === "interested" || kind === "meeting") tabs.push("interested");
  if (kind === "question" || kind === "objection" || kind === "notnow") tabs.push("questions");
  if (kind === "referral") tabs.push("referral");
  if (kind === "ooo") tabs.push("ooo");
  if (kind === "unsub" || kind === "bounce") tabs.push("optout");
  return tabs;
}

/** One reply in the Inbox. `text` is null when the words are in someone else's mailbox or the sequence tool. */
export type InboxItem = {
  id: number; leadId: string; name: string; title: string; company: string; email: string | null; ownerId: string; ownerName: string; at: Date; done: boolean;
  kind: ReplyKind; facts: string[]; tabs: InboxTab[]; text: string | null; textNote: string | null; source: "mailbox" | "sequence" | "demo"; stage: R.Stage; smsConsent: boolean;
  /** Whether the person really is on the opt-out list. The screen says so only when this is true. */
  optedOut: boolean;
};

type Act = { id: string; lead_id: string; at: Date; notes: string };
const REPLY_NOTES = `(a.notes like 'Replied%' or a.notes like 'A sequence email bounced%' or a.notes like 'Unsubscribed from sequence%')`;
const MATCH_MS = 2 * 3600_000;

/** The words of a reply, from the note itself (demo data), or the person's own mailbox message closest before the activity. */
function wordsFor(a: Act, mine: MailMessage[]): { text: string | null; source: InboxItem["source"] } {
  if (a.notes.startsWith("Replied: ")) return { text: a.notes.slice(9), source: "demo" };
  if (a.notes.startsWith("Replied to your email") || a.notes.startsWith("Replied asking you to stop")) {
    const m = mine.filter((x) => x.direction === "in" && x.leadId === a.lead_id && +x.at <= +a.at + 300_000 && +a.at - +x.at < MATCH_MS).sort((x, y) => +y.at - +x.at)[0];
    return { text: m?.text || null, source: "mailbox" };
  }
  return { text: null, source: "sequence" };
}

/** The Inbox for this person: a salesperson's own leads, the owner's whole team (or one person's leads with `box`). */
export function inbox(actor: Actor, opts: { box?: string } = {}): Promise<Result<{ items: InboxItem[]; boxes: { k: string; l: string }[] }>> {
  return run(actor, "sales.workspace", async (c) => ok(await load(c, opts.box)));
}

async function load(c: Ctx, box?: string): Promise<{ items: InboxItem[]; boxes: { k: string; l: string }[] }> {
  {
    const acts = (await c.q.query<Act>(`select a.id, a.lead_id, a.at, a.notes from sales.activities a
      where a.tenant_id = $1 and a.user_id is null and ${REPLY_NOTES} and a.at > now() - interval '60 days' order by a.at desc, a.id desc limit 300`, [c.tenantId])).rows;
    const sellers = await teamSellers({ q: c.q, tenantId: c.tenantId, userId: c.userId, isOwner: c.isOwner, seesTeam: c.seesTeam });
    const names = new Map(sellers.map((s) => [s.id, s.name]));
    const boxes = c.seesTeam ? [{ k: "all", l: "All team mailboxes" }, { k: "mine", l: "My mailbox" }, ...sellers.filter((s) => s.id !== c.userId).map((s) => ({ k: s.id, l: `${s.name} · leads` }))]
      : [{ k: "mine", l: "My mailbox" }];
    if (!acts.length) return { items: [], boxes };
    const leadIds = [...new Set(acts.map((a) => a.lead_id))];
    const leads = new Map((await R.leads(c.q, c.tenantId, c.seesTeam ? null : c.userId, 1000)).filter((l) => leadIds.includes(l.id)).map((l) => [l.id, l]));
    const consent = new Set((await c.q.query<{ id: string }>("select id from sales.leads where tenant_id = $1 and id = any($2::uuid[]) and sms_consent_at is not null", [c.tenantId, leadIds])).rows.map((r) => r.id));
    const done = new Set((await c.q.query<{ activity_id: string }>("select activity_id from sales.inbox_done where tenant_id = $1", [c.tenantId])).rows.map((r) => Number(r.activity_id)));
    const mine = await myMailbox.messages(c.q, leadIds);
    const known = [...leads.values()];
    // Every address we hold has to be on the list: a phone stopped by text says nothing about the email.
    const emails = await optedOutPeople(c.q, known.map((l) => ({ email: l.email }))), phones = await optedOutPeople(c.q, known.map((l) => ({ phone: l.phone })));
    const out = new Set(known.filter((l, i) => (l.email || l.phone) && (!l.email || emails.has(i)) && (!l.phone || phones.has(i))).map((l) => l.id));
    const want = !box || box === "all" || !c.seesTeam ? null : box === "mine" ? c.userId : box;
    const items: InboxItem[] = [];
    for (const a of acts) {
      const l = leads.get(a.lead_id);
      if (!l || (want && l.ownerId !== want)) continue;
      const { text, source } = wordsFor(a, mine);
      const sorted = a.notes.startsWith("A sequence email bounced") ? { kind: "bounce" as const, facts: [] }
        : a.notes.startsWith("Unsubscribed") || a.notes.startsWith("Replied asking you to stop") ? { kind: "unsub" as const, facts: [] }
        : classifyReply(text ?? "");
      const ownerName = l.ownerId === c.userId ? "You" : names.get(l.ownerId) ?? "A teammate";
      const textNote = text ? null : source === "mailbox"
        ? (l.ownerId === c.userId ? "The words of this reply aren’t available here. Read it in your mailbox." : `This reply is in ${ownerName}’s mailbox. Only they can read it here.`)
        : sorted.kind === "bounce" || sorted.kind === "unsub" ? null : "This reply came in through the email sequence. Read it in the mailbox the sequence sends from.";
      const isDone = done.has(Number(a.id));
      const optedOut = out.has(l.id);
      items.push({ id: Number(a.id), leadId: l.id, name: l.name, title: l.title, company: l.company, email: l.email, ownerId: l.ownerId, ownerName, at: a.at, done: isDone,
        kind: sorted.kind, facts: sorted.facts, tabs: tabsFor(sorted.kind, isDone, optedOut), text, textNote, source, stage: l.stage, smsConsent: consent.has(l.id), optedOut });
    }
    return { items, boxes };
  }
}

/** One conversation for the message screen: every reply and every email this person sent the lead, oldest first. */
export type ThreadMessage = { from: string; at: Date; text: string; out: boolean };

/** The conversation behind one Inbox item. Text the reader can't open (another person's mailbox) is left out. */
export function inboxThread(actor: Actor, activityId: number): Promise<Result<{ item: InboxItem; messages: ThreadMessage[] } | null>> {
  return run(actor, "sales.workspace", async (c) => {
    const item = (await load(c)).items.find((i) => i.id === activityId);
    if (!item) return ok(null);
    const mine = (await myMailbox.messages(c.q, [item.leadId])).filter((m) => m.text);
    const messages: ThreadMessage[] = mine.map((m) => ({ from: m.direction === "out" ? "You" : item.name, at: m.at, text: m.text, out: m.direction === "out" }));
    if (item.source === "demo" && item.text) {
      const sent = (await c.q.query<{ at: Date; notes: string }>(`select at, notes from sales.activities where tenant_id = $1 and lead_id = $2 and kind = 'email' and user_id is not null and at < $3
        order by at desc limit 1`, [c.tenantId, item.leadId, item.at])).rows[0];
      if (sent) messages.push({ from: item.ownerName, at: sent.at, text: sent.notes || "Email sent", out: true });
      messages.push({ from: item.name, at: item.at, text: item.text, out: false });
    }
    messages.sort((a, b) => +a.at - +b.at);
    return ok({ item, messages: messages.slice(-20) });
  });
}

const Done = z.object({ activityId: z.number().int().positive(), done: z.boolean() });

/** Marks a reply as dealt with (or brings it back). Audited; a salesperson only for replies on their own leads. */
export function markReplyDone(actor: Actor, meta: Meta, input: z.input<typeof Done>): Promise<Result<undefined>> {
  return run(actor, "sales.workspace", async (c) => {
    await writable(c);
    const p = Done.parse(input);
    const a = (await c.q.query<{ lead_id: string }>(`select a.lead_id from sales.activities a where a.tenant_id = $1 and a.id = $2 and a.user_id is null and ${REPLY_NOTES}`, [c.tenantId, p.activityId])).rows[0];
    if (!a) refuse("That reply no longer exists.");
    if (p.done) await c.q.query("insert into sales.inbox_done(tenant_id, activity_id, user_id) values ($1, $2, $3) on conflict do nothing", [c.tenantId, p.activityId, c.userId]);
    else await c.q.query("delete from sales.inbox_done where tenant_id = $1 and activity_id = $2", [c.tenantId, p.activityId]);
    await log(c, meta, { action: p.done ? "inbox.reply_done" : "inbox.reply_reopened", targetType: "lead", targetId: a.lead_id, label: p.done ? "Marked a reply as done" : "Moved a reply back to the Inbox" });
    return ok(undefined, p.done ? "Marked as done" : "Back in the Inbox");
  });
}
