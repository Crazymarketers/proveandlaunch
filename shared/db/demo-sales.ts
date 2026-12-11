/**
 * Demo sales data for one business, so the sales workspace (Autopilot, Sales Floor, Inbox, Conversations, Meetings,
 * Pipeline, Prospect lists) has something to show and try. Everything is fictional and clearly marked: every company name ends in "(demo)", every
 * reference starts with "demo:", every list name ends in "(demo)", emails use .example domains and phone numbers the
 * reserved +1 555 range, and meetings are flagged demo. Nothing here sends anything or spends credits.
 *
 * Runs as the migration owner (like the seed), inside the caller's transaction. Used by `npm run db:seed` for Northlake
 * Digital and by `npm run demo:sales -- "<business name>"` for any other business.
 */

import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { encryptForTenant } from "@/shared/security/crypto";
import { hashSubject } from "@/modules/privacy/subject";

type Q = Pick<Client, "query">;
const DAY = 86_400_000;
const ago = (days: number, h = 10) => { const d = new Date(Date.now() - days * DAY); d.setHours(h, 0, 0, 0); return d; };
const ahead = (days: number, h = 14) => { const d = new Date(Date.now() + days * DAY); d.setHours(h, 0, 0, 0); return d; };

/** One demo lead: who, where, which seller (0 = owner, 1/2 = first/second salesperson), and what has happened so far. */
type Seed = {
  key: string; name: string; title: string; company: string; industry: string; city: string; staff: number; seller: 0 | 1 | 2;
  stage: "new" | "contacted" | "meeting" | "proposal" | "won" | "lost"; value: number; created: number; sms?: boolean; outcome?: "interested" | "too_expensive" | "not_now" | "wrong_fit";
  signal?: string;
  acts: { kind: "call" | "email" | "note" | "meeting" | "text"; days: number; notes: string; outcome?: "interested" | "too_expensive" | "not_now" | "wrong_fit"; reply?: boolean }[];
  meeting?: { days: number; title: string };
};

const LEADS: Seed[] = [
  { key: "brightpath", name: "Meera Shah", title: "VP Operations", company: "Brightpath Health", industry: "Healthcare", city: "Austin, TX", staff: 420, seller: 1, stage: "contacted", value: 2800000, created: 9, outcome: "interested",
    signal: "Hiring 3 operations analysts", acts: [{ kind: "call", days: 1, outcome: "interested", notes: "Asked for the case study and pricing. Wants David on the next call." }], meeting: { days: -0.1, title: "Intro call · Brightpath" } },
  { key: "lonestar", name: "Tomás Ortega", title: "Head of Logistics", company: "Lonestar Freight", industry: "Logistics", city: "Fort Worth, TX", staff: 260, seller: 1, stage: "contacted", value: 1500000, created: 12,
    signal: "Opened a second depot", acts: [{ kind: "email", days: 3, notes: "Sent: intro and two customer stories" }, { kind: "email", days: 0.2, reply: true, notes: "Replied: Interested. What does a 3-person team cost per month?" }] },
  { key: "coastline", name: "Ana Lima", title: "Practice Manager", company: "Coastline Dental", industry: "Dental", city: "Houston, TX", staff: 45, seller: 2, stage: "contacted", value: 600000, created: 8, sms: true,
    acts: [{ kind: "call", days: 4, notes: "Agreed to get texts about times. Busy on weekdays." }, { kind: "email", days: 3, notes: "Sent: three time slots for a demo" }, { kind: "email", days: 0.5, reply: true, notes: "Replied: Happy to chat next week. Tuesday or Wednesday works." }] },
  { key: "summit", name: "Ben Carter", title: "Owner", company: "Summit Roofing", industry: "Construction", city: "Plano, TX", staff: 80, seller: 2, stage: "contacted", value: 900000, created: 10,
    acts: [{ kind: "call", days: 2, outcome: "interested", notes: "Booked a demo for tomorrow afternoon." }], meeting: { days: 1, title: "Demo with Summit Roofing" } },
  { key: "orbit", name: "Kemi Adeyemi", title: "CFO", company: "Orbit Payments", industry: "Fintech", city: "Dallas, TX", staff: 150, seller: 1, stage: "contacted", value: 0, created: 14, outcome: "wrong_fit",
    acts: [{ kind: "call", days: 3, outcome: "wrong_fit", notes: "Already signed a 2-year contract with another vendor." }] },
  { key: "vela", name: "Priya Nair", title: "Director of Sales", company: "Vela Software", industry: "Software", city: "Austin, TX", staff: 210, seller: 2, stage: "new", value: 0, created: 4, signal: "Raised a Series B" , acts: [] },
  { key: "redwood", name: "Marcus Lee", title: "COO", company: "Redwood Clinics", industry: "Healthcare", city: "San Antonio, TX", staff: 330, seller: 2, stage: "new", value: 0, created: 4, signal: "Hiring 5 front-desk staff", acts: [{ kind: "email", days: 2, notes: "Sent: intro about front-desk hiring" }, { kind: "email", days: 1.5, reply: true, notes: "Replied: I am out of the office until Monday with limited access to email." }] },
  { key: "tidewater", name: "Grace Kim", title: "Head of Growth", company: "Tidewater Foods", industry: "Food", city: "Houston, TX", staff: 190, seller: 2, stage: "new", value: 0, created: 5, signal: "New product line announced", acts: [] },
  { key: "harborview", name: "Daniel Osei", title: "Managing Partner", company: "Harborview Legal", industry: "Legal", city: "Dallas, TX", staff: 60, seller: 1, stage: "proposal", value: 3600000, created: 21,
    acts: [{ kind: "meeting", days: 6, notes: "Demo went well. Sent the proposal for 12 months." }, { kind: "email", days: 5, notes: "Sent: proposal and order form" }, { kind: "email", days: 0.9, reply: true, notes: "Replied: We tried an agency last year and it went badly. Not keen to repeat that." }] },
  { key: "northstar", name: "Lena Fischer", title: "VP Customer Success", company: "Northstar Analytics", industry: "Software", city: "Remote", staff: 120, seller: 0, stage: "meeting", value: 2000000, created: 7,
    acts: [{ kind: "call", days: 3, outcome: "interested", notes: "Wants to see reporting. Meeting next week." }, { kind: "email", days: 2, notes: "Sent: reporting overview" }, { kind: "email", days: 1, reply: true, notes: "Replied: Do you do HIPAA work? And are your engineers US-based?" }], meeting: { days: 6, title: "Reporting walkthrough · Northstar" } },
  { key: "pinecrest", name: "Owen Brooks", title: "Operations Lead", company: "Pinecrest Hotels", industry: "Hospitality", city: "Galveston, TX", staff: 540, seller: 1, stage: "contacted", value: 1200000, created: 6,
    acts: [{ kind: "call", days: 1, outcome: "not_now", notes: "Busy until the new quarter. Asked for a short note to keep on file." }, { kind: "email", days: 0.9, notes: "Sent: short note to keep on file" }, { kind: "email", days: 0.3, reply: true, notes: "Replied: You should also loop in Priyanka Nair, our VP Platform. She owns this budget." }] },
  { key: "atlas", name: "Sofia Ramos", title: "Head of Procurement", company: "Atlas Manufacturing", industry: "Manufacturing", city: "Arlington, TX", staff: 900, seller: 0, stage: "won", value: 4800000, created: 40,
    acts: [{ kind: "note", days: 9, notes: "Signed the annual plan." }] },
  { key: "meadow", name: "Chris Allen", title: "Founder", company: "Meadow Pet Care", industry: "Retail", city: "Frisco, TX", staff: 25, seller: 2, stage: "lost", value: 0, created: 30, outcome: "too_expensive",
    acts: [{ kind: "call", days: 12, outcome: "too_expensive", notes: "Budget is too small this year." }] },
];

/** Demo leads in the demo sequencer's sample sequences (Sequences screen): sequence id and name, status, days since added. */
const ENROL: Record<string, [string, string, string, number]> = {
  lonestar: ["demo-intro", "Intro · 3 emails over 10 days", "replied", 3], tidewater: ["demo-intro", "Intro · 3 emails over 10 days", "active", 2],
  vela: ["demo-intro", "Intro · 3 emails over 10 days", "active", 1], redwood: ["demo-intro", "Intro · 3 emails over 10 days", "active", 2],
  harborview: ["demo-followup", "Follow-up after a call", "replied", 5], pinecrest: ["demo-followup", "Follow-up after a call", "active", 1],
  northstar: ["demo-followup", "Follow-up after a call", "finished", 9],
};

/**
 * Prospects that are not leads yet: found companies with one person each, already "revealed" so trying them never calls a
 * paid data source. They fill the prospect lists and let people try "Add to my leads" without touching real data.
 */
type Prospect = { key: string; name: string; title: string; company: string; industry: string; city: string; staff: number; signal?: string };
const PROSPECTS: Prospect[] = [
  { key: "lakeside", name: "Hannah Price", title: "Clinic Director", company: "Lakeside Family Clinic", industry: "Healthcare", city: "Austin, TX", staff: 70, signal: "Hiring 2 receptionists" },
  { key: "bluebonnet", name: "Victor Chen", title: "COO", company: "Bluebonnet Home Care", industry: "Healthcare", city: "Dallas, TX", staff: 310, signal: "Opened a new branch" },
  { key: "riverbend", name: "Amara Okafor", title: "Practice Owner", company: "Riverbend Dental", industry: "Dental", city: "San Antonio, TX", staff: 35 },
  { key: "copperline", name: "Jake Morrison", title: "VP Operations", company: "Copperline Logistics", industry: "Logistics", city: "Laredo, TX", staff: 480, signal: "Hiring 4 dispatchers" },
  { key: "greenfield", name: "Rachel Stone", title: "Head of Sales", company: "Greenfield Software", industry: "Software", city: "Austin, TX", staff: 95, signal: "Raised a seed round" },
  { key: "ironclad", name: "Luis Herrera", title: "Owner", company: "Ironclad Builders", industry: "Construction", city: "El Paso, TX", staff: 140 },
  { key: "sunset", name: "Fatima Bello", title: "General Manager", company: "Sunset Suites", industry: "Hospitality", city: "Corpus Christi, TX", staff: 220, signal: "Hiring front-desk staff" },
  { key: "keystone", name: "Noah Becker", title: "Managing Partner", company: "Keystone Accounting", industry: "Accounting", city: "Houston, TX", staff: 55 },
];

/** Demo prospect lists: name (always ends in "(demo)"), why it exists, who made it, and which demo companies are on it. */
const LISTS: { name: string; why: string; source: "search" | "owner"; keys: string[] }[] = [
  { name: "Texas healthcare clinics (demo)", why: "Clinics and care groups in Texas with 30 to 500 staff.", source: "search",
    keys: ["brightpath", "redwood", "coastline", "lakeside", "bluebonnet", "riverbend"] },
  { name: "Hiring this month (demo)", why: "Companies with a hiring signal in the last 30 days.", source: "search",
    keys: ["brightpath", "redwood", "vela", "lakeside", "copperline", "sunset", "greenfield"] },
  { name: "Owner's follow-up list (demo)", why: "Warm deals to push before the end of the month.", source: "owner",
    keys: ["northstar", "harborview", "pinecrest", "lonestar", "summit"] },
];

/** Result of a load: how many leads, meetings and prospect lists were added, or why nothing was. */
export type DemoResult = { leads: number; meetings: number; lists: number; skipped?: string };

/**
 * Adds the demo leads to a business. Skips when the demo is already there, unless `reset` removes the old demo first.
 * Sellers are the owner and up to two active salespeople; with no salespeople every lead goes to the owner.
 */
export async function loadSalesDemo(q: Q, tenantId: string, opts: { reset?: boolean } = {}): Promise<DemoResult> {
  const have = (await q.query("select 1 from sales.companies where tenant_id = $1 and ref like 'demo:%' limit 1", [tenantId])).rowCount;
  if (have && !opts.reset) return { leads: 0, meetings: 0, lists: 0, skipped: "Demo data is already loaded for this business." };
  if (have) await removeSalesDemo(q, tenantId);
  const owner = (await q.query<{ id: string }>("select id from identity.users where tenant_id = $1 and role = 'owner' and status = 'active' order by created_at limit 1", [tenantId])).rows[0];
  if (!owner) return { leads: 0, meetings: 0, lists: 0, skipped: "The business has no active owner yet." };
  const reps = (await q.query<{ id: string }>("select id from identity.users where tenant_id = $1 and role = 'sales' and status = 'active' order by name limit 2", [tenantId])).rows;
  const seller = (n: 0 | 1 | 2) => (n === 0 ? owner.id : reps[n - 1]?.id ?? reps[0]?.id ?? owner.id);
  let meetings = 0;
  const found: Record<string, { co: string; ct: string }> = {};
  for (const l of LEADS) {
    const domain = l.company.toLowerCase().replace(/[^a-z]+/g, "") + ".example";
    const signals = l.signal ? JSON.stringify([{ kind: "hiring", text: l.signal, when: new Date(Date.now() - 3_600_000).toISOString().slice(0, 10) }]) : "[]";
    const co = (await q.query<{ id: string }>(`insert into sales.companies(tenant_id, ref, name, industry, city, staff, size_band, website, signals, people_found, source)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,3,'demo') returning id`,
      [tenantId, `demo:${l.key}`, `${l.company} (demo)`, l.industry, l.city, l.staff, l.staff > 500 ? "501-1000" : l.staff > 200 ? "201-500" : l.staff > 50 ? "51-200" : "11-50", `https://${domain}`, signals])).rows[0].id;
    const email = `${l.name.split(" ")[0].normalize("NFD").replace(/[^a-zA-Z]/g, "").toLowerCase()}@${domain}`;
    const phone = `+1555${String(1000000 + LEADS.indexOf(l) * 7919).slice(0, 7)}`;
    const ct = (await q.query<{ id: string }>(`insert into sales.contacts(tenant_id, company_id, ref, name, title, email_masked, phone_masked, email, phone, verified, verified_at, revealed_at, revealed_by, phone_state, phone_revealed_at, phone_dnc, source)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,true,now(),now(),$10,'ok',now(),false,'demo') returning id`,
      [tenantId, co, `demo:${l.key}:1`, l.name, l.title, email.replace(/^(.).*@/, "$1•••@"), phone.slice(0, 5) + "•••" + phone.slice(-2), email, phone, owner.id])).rows[0].id;
    found[l.key] = { co, ct };
    const who = seller(l.seller);
    const lead = (await q.query<{ id: string }>(`insert into sales.leads(tenant_id, contact_id, company_id, owner_id, stage, value_cents, last_outcome, lost_reason, source, created_at, updated_at, sms_consent_at, sms_consent_by)
      values ($1,$2,$3,$4,$5,$6,$7,$8,'demo',$9,$9,$10,$11) returning id`,
      [tenantId, ct, co, who, l.stage, l.value, l.outcome ?? null, l.stage === "lost" ? "Too expensive" : null, ago(l.created), l.sms ? ago(4) : null, l.sms ? who : null])).rows[0].id;
    for (const a of l.acts) {
      const at = new Date(Date.now() - a.days * DAY);
      await q.query("insert into sales.activities(tenant_id, lead_id, user_id, kind, outcome, notes, at) values ($1,$2,$3,$4,$5,$6,$7)",
        [tenantId, lead, a.reply ? null : who, a.kind, a.outcome ?? null, a.notes, at]);
      if (a.kind === "call") await demoCall(q, tenantId, { lead, who, key: l.key, at, phone, talk: a.outcome ? 240 + (LEADS.indexOf(l) * 97) % 480 : 0, transcript: TRANSCRIPTS[l.key] });
    }
    const en = ENROL[l.key];
    if (en) {
      await q.query(`insert into integrations.outreach_enrolments(tenant_id, lead_id, provider_key, external_id, sequence_id, sequence_name, subject_hash, status, last_event_at, created_by, created_at)
        values ($1,$2,'mock',$3,$4,$5,$6,$7,$8,$9,$10)`, [tenantId, lead, `demo:seq:${l.key}`, en[0], en[1], hashSubject("email", email), en[2], ago(Math.max(0, en[3] - 1)), who, ago(en[3])]);
    }
    if (l.meeting) {
      const start = l.meeting.days < 0 ? new Date(Date.now() + l.meeting.days * DAY) : ahead(l.meeting.days);
      await q.query(`insert into sales.meetings(tenant_id, lead_id, owner_id, title, starts_at, ends_at, time_zone, join_url, status, response, demo)
        values ($1,$2,$3,$4,$5,$6,'America/Chicago',null,'scheduled','accepted',true)`, [tenantId, lead, who, l.meeting.title, start, new Date(+start + 30 * 60_000)]);
      meetings++;
    }
  }
  for (const [i, p] of PROSPECTS.entries()) found[p.key] = await demoCompany(q, tenantId, owner.id, p, LEADS.length + i);
  for (const l of LISTS) {
    const list = (await q.query<{ id: string }>("insert into sales.lists(tenant_id, name, why, source, created_by) values ($1,$2,$3,$4,$5) returning id",
      [tenantId, l.name, l.why, l.source, owner.id])).rows[0].id;
    for (const k of l.keys) {
      await q.query("insert into sales.list_members(tenant_id, list_id, company_id, contact_id, added_by) values ($1,$2,$3,$4,$5)", [tenantId, list, found[k].co, found[k].ct, owner.id]);
    }
  }
  // Bring back the demo number from an earlier load, or add one, but only when the business has no real active number.
  await q.query("update integrations.phone_numbers set status = 'active', released_at = null where tenant_id = $1 and external_id = 'demo:number' and status = 'released' and not exists (select 1 from integrations.phone_numbers where tenant_id = $1 and status = 'active')", [tenantId]);
  const numbers = (await q.query("select 1 from integrations.phone_numbers where tenant_id = $1 and (status = 'active' or external_id = 'demo:number') limit 1", [tenantId])).rowCount;
  if (!numbers) {
    await q.query(`insert into integrations.phone_numbers(tenant_id, provider_key, external_id, e164, locality, status, texting, monthly_credits, ordered_by)
      values ($1,'mock','demo:number','+15550100100','Demo','active','unregistered',0,$2)`, [tenantId, owner.id]);
  }
  return { leads: LEADS.length, meetings, lists: LISTS.length };
}

/** A found demo company with one already-revealed person, for prospects that are not leads yet. */
async function demoCompany(q: Q, tenantId: string, ownerId: string, p: Prospect, n: number) {
  const domain = p.company.toLowerCase().replace(/[^a-z]+/g, "") + ".example";
  const signals = p.signal ? JSON.stringify([{ kind: "hiring", text: p.signal, when: new Date(Date.now() - 3_600_000).toISOString().slice(0, 10) }]) : "[]";
  const co = (await q.query<{ id: string }>(`insert into sales.companies(tenant_id, ref, name, industry, city, staff, size_band, website, signals, people_found, source)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,1,'demo') returning id`,
    [tenantId, `demo:${p.key}`, `${p.company} (demo)`, p.industry, p.city, p.staff, p.staff > 200 ? "201-500" : p.staff > 50 ? "51-200" : "11-50", `https://${domain}`, signals])).rows[0].id;
  const email = `${p.name.split(" ")[0].toLowerCase()}@${domain}`;
  const phone = `+1555${String(1000000 + n * 7919).slice(0, 7)}`;
  const ct = (await q.query<{ id: string }>(`insert into sales.contacts(tenant_id, company_id, ref, name, title, email_masked, phone_masked, email, phone, verified, verified_at, revealed_at, revealed_by, phone_state, phone_revealed_at, phone_dnc, source)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,true,now(),now(),$10,'ok',now(),false,'demo') returning id`,
    [tenantId, co, `demo:${p.key}:1`, p.name, p.title, email.replace(/^(.).*@/, "$1•••@"), phone.slice(0, 5) + "•••" + phone.slice(-2), email, phone, ownerId])).rows[0].id;
  return { co, ct };
}

/** Fictional call transcripts for the Conversations screens. */
const TRANSCRIPTS: Record<string, string> = {
  brightpath: "Rep: Hi Meera, thanks for taking the call. This call may be recorded.\nMeera: Sure, go ahead.\nRep: You're hiring three operations analysts. What is driving that?\nMeera: Our intake volume doubled since spring and the team is underwater.\nRep: That's the pattern we see. Would a case study from a clinic group your size help?\nMeera: Yes, and pricing. I'd like David from finance on the next call.\nRep: Great. I'll send both today and suggest times for next week.",
  summit: "Rep: Hi Ben, this call may be recorded.\nBen: Fine.\nRep: You mentioned scheduling crews is the headache. How do you do it today?\nBen: Whiteboard and a lot of phone calls.\nRep: Let's look at it together. Does tomorrow afternoon work for a demo?\nBen: Tomorrow at two works.",
};

/** A finished demo call on the demo number: recorded (with consent played) and transcribed when a transcript is given. */
async function demoCall(q: Q, tenantId: string, c: { lead: string; who: string; key: string; at: Date; phone: string; talk: number; transcript?: string }) {
  const id = randomUUID();
  const rec = !!c.transcript;
  let transcript: string | null = null;
  if (c.transcript) { try { transcript = encryptForTenant(c.transcript, tenantId, `${id}:transcript`); } catch { transcript = null; } }
  await q.query(`insert into integrations.calls(id, tenant_id, lead_id, user_id, provider_key, external_id, direction, peer_masked, status, recorded, consent_source, consent_at,
      started_at, answered_at, ended_at, duration_sec, end_reason, recording_status, transcript_ct, transcript_at)
    values ($1,$2,$3,$4,'mock',$5,'outbound',$6,'completed',$7,$8,$9,$9,$10,$11,$12,$13,'none',$14,$15)`,
    [id, tenantId, c.lead, c.who, `demo:call:${c.key}:${+c.at}`, `${c.phone.slice(0, 5)}•••${c.phone.slice(-2)}`, rec, rec ? "played" : null, c.at,
      c.talk ? new Date(+c.at + 20_000) : null, new Date(+c.at + 20_000 + c.talk * 1000), c.talk, c.talk ? "hangup" : "no_answer", transcript, transcript ? c.at : null]);
}

/**
 * The removal steps, in order. $1 is the business id, $2 the demo's list names. Kept as data so the SQL-editor script
 * (demo-sql.ts) removes exactly what removeSalesDemo removes.
 */
const REMOVE_STEPS = [
  // Only the demo's own list names; a real list is never removed, even if demo companies were added to it.
  "delete from sales.lists where tenant_id = $1 and name = any($2::text[])",
  // Deleting a lead removes its activities, meetings, drafts and automatic follow-ups (foreign keys cascade);
  // deleting a company removes its contacts and list entries.
  "delete from sales.leads where tenant_id = $1 and company_id in (select id from sales.companies where tenant_id = $1 and ref like 'demo:%')",
  "delete from sales.companies where tenant_id = $1 and ref like 'demo:%'",
  "delete from integrations.outreach_enrolments where tenant_id = $1 and provider_key = 'mock' and external_id like 'demo:seq:%'",
  "delete from integrations.calls where tenant_id = $1 and provider_key = 'mock' and external_id like 'demo:call:%'",
  "update integrations.phone_numbers set status = 'released', released_at = now() where tenant_id = $1 and external_id = 'demo:number' and status = 'active'",
];

/** Removes the demo leads, prospects and lists (and everything hanging off them) from a business. Real rows are never touched. */
export async function removeSalesDemo(q: Q, tenantId: string): Promise<void> {
  const names = LISTS.map((l) => l.name);
  for (const step of REMOVE_STEPS) await q.query(step, step.includes("$2") ? [tenantId, names] : [tenantId]);
}

/** The same removal as plain SQL for one business, for the Supabase SQL editor. The id must already be checked as a uuid. */
export function removeSalesDemoSql(tenantId: string): string {
  if (!/^[0-9a-f-]{36}$/.test(tenantId)) throw new Error("Not a business id");
  const names = "array[" + LISTS.map((l) => `'${l.name.replace(/'/g, "''")}'`).join(", ") + "]";
  return REMOVE_STEPS.map((s) => s.replaceAll("$1", `'${tenantId}'`).replaceAll("$2", names) + ";").join("\n");
}
