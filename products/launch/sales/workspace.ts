/**
 * Reads and small writes shared by the sales workspace screens that came with the 62-screen handoff (Autopilot, Sales
 * Floor, Inbox, Meetings): the open leads a person works with their latest touches, the team's sellers, and SMS consent.
 * Always inside the caller's business transaction (RLS); a salesperson sees their own leads, the owner everyone's.
 */

import "server-only";
import { z } from "zod";
import { sells, sellsHere, type Actor } from "@/platform/identity";
import { listPeople } from "@/platform/identity";
import { isOptedOut } from "@/platform/privacy";
import { log, ok, refuse, run, type Meta, type Result, writable } from "./common";
import type { Who } from "./assistant";
import { ownLead } from "./leads";
import { sendText } from "./calls";
import * as R from "./repo";
import type { LeadRow } from "./repo";

/** An open lead with the latest touches the workspace screens and Autopilot decide on. */
export type WorkLead = LeadRow & {
  ownerName: string | null;
  /** The last thing a person on the team did with this lead (call, email, text, meeting, note). */
  lastTouchAt: Date | null;
  /** The last email to them, from a person or a sequence. */
  lastEmailAt: Date | null;
  /** When they last replied to an email, and that reply's activity id (so a reply is handled once). */
  lastReplyAt: Date | null;
  replyId: number | null;
  /** The next meeting with them that hasn't been cancelled. */
  nextMeetingAt: Date | null;
  smsConsent: boolean;
  optedOut: boolean;
  /** The last logged call: its activity id, when, and its outcome tag. */
  lastCall: { id: number; at: Date; outcome: R.Outcome | null } | null;
  signals: R.Signal[];
};

type Db = { id: string; last_touch: Date | null; last_email: Date | null; last_reply: Date | null; reply_id: string | null; next_meeting: Date | null;
  sms_consent_at: Date | null; signals: R.Signal[] | null; call: { id: number; at: string; outcome: R.Outcome | null } | null };

/** Open leads (not won or lost) this person works, newest activity first, with their touches. */
export async function workLeads(c: Who, opts: { includeClosed?: boolean; limit?: number } = {}): Promise<WorkLead[]> {
  const leads = (await R.leads(c.q, c.tenantId, c.seesTeam ? null : c.userId, opts.limit ?? 500)).filter((l) => opts.includeClosed || (l.stage !== "won" && l.stage !== "lost"));
  if (!leads.length) return [];
  const ids = leads.map((l) => l.id);
  const extra = (await c.q.query<Db>(`
    select l.id, l.sms_consent_at, co.signals,
      (select max(a.at) from sales.activities a where a.tenant_id = l.tenant_id and a.lead_id = l.id and a.user_id is not null and a.kind in ('call','email','meeting','text','note')) last_touch,
      (select max(a.at) from sales.activities a where a.tenant_id = l.tenant_id and a.lead_id = l.id and a.kind in ('email','sequence') and a.notes not like 'Replied%') last_email,
      (select a.at from sales.activities a where a.tenant_id = l.tenant_id and a.lead_id = l.id and a.user_id is null and a.notes like 'Replied%' order by a.at desc, a.id desc limit 1) last_reply,
      (select a.id from sales.activities a where a.tenant_id = l.tenant_id and a.lead_id = l.id and a.user_id is null and a.notes like 'Replied%' order by a.at desc, a.id desc limit 1) reply_id,
      (select json_build_object('id', a.id, 'at', a.at, 'outcome', a.outcome) from sales.activities a where a.tenant_id = l.tenant_id and a.lead_id = l.id and a.kind = 'call' and a.user_id is not null order by a.at desc, a.id desc limit 1) call,
      (select min(m.starts_at) from sales.meetings m where m.tenant_id = l.tenant_id and m.lead_id = l.id and m.status = 'scheduled' and m.ends_at > now()) next_meeting
    from sales.leads l join sales.companies co on co.id = l.company_id
    where l.tenant_id = $1 and l.id = any($2::uuid[])`, [c.tenantId, ids])).rows;
  const names = c.seesTeam ? await ownerNames(c, leads.map((l) => l.ownerId)) : new Map<string, string>();
  const by = new Map(extra.map((r) => [r.id, r]));
  const out: WorkLead[] = [];
  for (const l of leads) {
    const x = by.get(l.id);
    out.push({ ...l, ownerName: names.get(l.ownerId) ?? null, lastTouchAt: x?.last_touch ?? null, lastEmailAt: x?.last_email ?? null, lastReplyAt: x?.last_reply ?? null,
      replyId: x?.reply_id ? Number(x.reply_id) : null, nextMeetingAt: x?.next_meeting ?? null, smsConsent: !!x?.sms_consent_at, signals: x?.signals ?? [],
      lastCall: x?.call ? { id: Number(x.call.id), at: new Date(x.call.at), outcome: x.call.outcome } : null,
      optedOut: await isOptedOut(c.q, { email: l.email, phone: l.phone }) });
  }
  return out;
}

async function ownerNames(c: Who, ids: string[]): Promise<Map<string, string>> {
  const want = new Set(ids);
  return new Map((await listPeople(c.q, c.tenantId)).filter((u) => want.has(u.id)).map((u) => [u.id, u.name]));
}

/** Active people who sell: the owner and salespeople, with how many open leads each holds. */
export async function teamSellers(c: Who): Promise<{ id: string; name: string; role: string; open: number }[]> {
  const people = (await listPeople(c.q, c.tenantId)).filter((u) => u.status === "active" && sells(u));
  const counts = (await c.q.query<{ owner_id: string; n: number }>("select owner_id, count(*)::int n from sales.leads where tenant_id = $1 and stage not in ('won','lost') group by owner_id", [c.tenantId])).rows;
  const by = new Map(counts.map((r) => [r.owner_id, r.n]));
  return people.map((u) => ({ id: u.id, name: u.name, role: u.jobs.find((r) => sellsHere(r)) ?? u.role, open: by.get(u.id) ?? 0 }));
}

/** The ways a person can agree to texts, kept in step with migration 0112's check (finding IND-004). */
export const CONSENT_HOW = ["call", "text_reply", "email", "web_form", "in_writing"] as const;
/** How each way of agreeing is shown, and written into the audit entry. */
export const CONSENT_HOW_LABEL: Record<(typeof CONSENT_HOW)[number], string> = {
  call: "On a call", text_reply: "Replied to a text", email: "By email", web_form: "On a web form", in_writing: "In writing",
};

const Consent = z.discriminatedUnion("consent", [
  z.object({ leadId: z.string(), consent: z.literal(true),
    how: z.enum(CONSENT_HOW, { message: "Say how they agreed to texts." }),
    words: z.string().trim().max(500, "Keep their words under 500 characters.").optional() }),
  z.object({ leadId: z.string(), consent: z.literal(false) }),
]);

/**
 * Records (or clears) that this person agreed to receive texts. The new screens text only people with consent on
 * record. Audited, with who recorded it and when.
 */
export function recordSmsConsent(actor: Actor, meta: Meta, input: z.input<typeof Consent>): Promise<Result<undefined>> {
  return run(actor, "sales.workspace", async (c) => {
    await writable(c);
    const p = Consent.parse(input);
    const l = (await ownLead(c, p.leadId, { forWrite: true }))!;
    if (p.consent && await isOptedOut(c.q, { email: null, phone: l.phone })) refuse(`${l.name} opted out of texts. They have to text START to opt back in.`);
    // How, when, who and their words are kept together, so the business can show the consent if it's ever questioned.
    const how = p.consent ? p.how : null, words = p.consent && p.words ? p.words : null;
    await c.q.query("update sales.leads set sms_consent_at = $3, sms_consent_by = $4, sms_consent_how = $5, sms_consent_words = $6, updated_at = now() where tenant_id = $1 and id = $2",
      [c.tenantId, l.id, p.consent ? new Date() : null, p.consent ? c.userId : null, how, words]);
    const said = how ? `Agreed to receive texts (${CONSENT_HOW_LABEL[how]})${words ? `: “${words}”` : ""}` : "Text consent cleared";
    await R.addActivity(c.q, c.tenantId, { leadId: l.id, userId: c.userId, kind: "note", outcome: null, notes: said.slice(0, 2000) });
    await log(c, meta, { action: p.consent ? "lead.sms_consent_recorded" : "lead.sms_consent_cleared", targetType: "lead", targetId: l.id,
      label: p.consent ? `Recorded that ${l.name} agreed to texts` : `Cleared text consent for ${l.name}`, field: "How they agreed", after: how ? CONSENT_HOW_LABEL[how] : undefined });
    return ok(undefined, p.consent ? "Text consent recorded" : "Text consent cleared");
  });
}

/** Whether this person has text consent on record (the lead must be one this person works). */
export async function hasSmsConsent(c: Who, leadId: string): Promise<boolean> {
  const l = await ownLead(c, leadId);
  if (!l) return false;
  return !!(await c.q.query<{ at: Date | null }>("select sms_consent_at at from sales.leads where tenant_id = $1 and id = $2", [c.tenantId, l.id])).rows[0]?.at;
}

/**
 * A text from the new screens: only to someone with text consent on record, then exactly like any other text (the
 * opt-out line on every message, the do-not-contact list, carrier registration, sending hours).
 */
export async function sendConsentedText(actor: Actor, meta: Meta, input: { leadId: string; body: string }): Promise<Result<{ segments: number }>> {
  const allowed = await run(actor, "sales.workspace", async (c) => ok(await hasSmsConsent(c, input.leadId)));
  if (!allowed.ok) return allowed;
  if (!allowed.data) return { ok: false, error: "They haven’t agreed to texts. Record their consent first (they said yes on a call or in a reply)." };
  return sendText(actor, meta, input);
}

/** The business's saved sales setup (every section), for screens that follow its settings (time zone, limits). */
export async function getSetupData(c: Who): Promise<Record<string, unknown>> {
  return R.getSetup(c.q, c.tenantId);
}

/** Per person since a time: calls logged and follow-ups (emails and texts) sent by a person. */
export async function touchesByUser(c: Who, since: Date): Promise<{ userId: string; calls: number; followUps: number }[]> {
  return (await c.q.query<{ user_id: string; calls: number; follow: number }>(`select user_id, count(*) filter (where kind = 'call')::int calls,
      count(*) filter (where kind in ('email','text'))::int follow from sales.activities where tenant_id = $1 and at >= $2 and user_id is not null group by user_id`,
    [c.tenantId, since])).rows.map((r) => ({ userId: r.user_id, calls: r.calls, followUps: r.follow }));
}
