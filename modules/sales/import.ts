import "server-only";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Actor } from "@/modules/identity/permissions";
import { isEmail, maskPhone, normalizeEmail, optedOutPeople } from "@/modules/privacy";
import { publishMany } from "@/shared/events/outbox";
import { audit } from "@/shared/security/audit";
import { ok, refuse, run, writable, type Meta, type Result } from "./common";

/**
 * Bring your own leads (gap review 2026-12-06). ProveAndLaunch is for businesses that already have revenue, so they already
 * have leads and customers: in a spreadsheet, an old CRM, a sign-up form or an ad platform's lead export. Until now the only
 * way in was paid prospect search. Owners and salespeople paste rows (CSV or straight from a spreadsheet) and each person
 * becomes a lead owned by whoever imported them. Leads from an ad carry that ad's experiment, so their calls, meetings and
 * wins reach Learning like research leads do (through lead.created and the sales → learning consumer).
 *
 * Safety: the shared opt-out list and the business's do-not-contact list are checked for every row and those people are
 * skipped (never stored); duplicates in the paste or already in the business are skipped; nothing is charged (it's the
 * business's own data); one audit entry per import with counts only, never names or contact details.
 */

/** The most people one import may carry. */
export const MAX_IMPORT_ROWS = 500;
/** What happened to an import: created leads and why others were skipped. */
export type ImportSummary = { created: number; skipped: { optedOut: number; duplicate: number; alreadyLead: number }; leadIds: string[] };

const HEADERS: Record<string, "name" | "first" | "last" | "email" | "phone" | "company" | "title" | "website"> = {
  name: "name", "full name": "name", contact: "name", "contact name": "name",
  "first name": "first", firstname: "first", "given name": "first", "last name": "last", lastname: "last", surname: "last", "family name": "last",
  email: "email", "email address": "email", "e-mail": "email", "work email": "email",
  phone: "phone", "phone number": "phone", mobile: "phone", telephone: "phone", "mobile phone": "phone",
  company: "company", "company name": "company", organization: "company", organisation: "company", account: "company", business: "company",
  title: "title", "job title": "title", role: "title", position: "title",
  website: "website", "company website": "website", domain: "website",
};

/** Splits one line on tabs (spreadsheet copy) or on commas outside double quotes (CSV, with "" as an escaped quote). */
export function splitRow(line: string): string[] {
  if (line.includes("\t")) return line.split("\t").map((s) => s.trim());
  const out: string[] = []; let cur = "", quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "\"") { if (quoted && line[i + 1] === "\"") { cur += "\""; i++; } else quoted = !quoted; continue; }
    if (ch === "," && !quoted) { out.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  out.push(cur.trim());
  return out;
}

/** Strips characters a spreadsheet would run as a formula and control characters, and trims to a length. */
// Spaces before a formula character are stripped too: " =HYPERLINK(…)" (or a tab before it) used to keep its "=".
const clean = (s: string | undefined, max: number) => (s ?? "").replace(/[\u0000-\u001F\u007F]/g, " ").replace(/^[\s=+\-@]+/, "").trim().slice(0, max);
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex").slice(0, 32);
const maskEmail = (e: string) => { const [l, d] = e.split("@"); return `${l[0]}•••@${d}`; };

/** One person read from a row. */
export type ImportPerson = { name: string; email: string | null; phone: string | null; company: string; title: string; website: string | null };

/**
 * Reads pasted rows into people. The first row must name the columns (Name or First/Last name, Email, Phone, Company,
 * Title, Website, in any order). Each person needs a name and an email or phone. Throws a refusal naming the row to fix.
 */
export function parsePeople(text: string): ImportPerson[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) refuse("Paste a header row (for example Name, Email, Phone, Company) and at least one person.", "text");
  const head = splitRow(lines[0]).map((h) => HEADERS[h.toLowerCase().replace(/[_*]/g, " ").replace(/\s+/g, " ").trim()]);
  if (!head.includes("name") && !head.includes("first")) refuse("The first row needs a Name column (or First name and Last name).", "text");
  if (!head.includes("email") && !head.includes("phone")) refuse("The first row needs an Email or Phone column.", "text");
  if (lines.length - 1 > MAX_IMPORT_ROWS) refuse(`Import up to ${MAX_IMPORT_ROWS} people at a time.`, "text");
  return lines.slice(1).map((line, n) => {
    const v = splitRow(line);
    const get = (k: string) => { const i = head.indexOf(k as never); return i >= 0 ? v[i] : undefined; };
    const name = clean(get("name") || [get("first"), get("last")].filter(Boolean).join(" "), 200);
    const rawEmail = clean(get("email"), 320), rawPhone = clean(get("phone"), 40);
    const email = rawEmail ? normalizeEmail(rawEmail) : null;
    const digits = rawPhone.replace(/\D/g, "");
    if (!name) refuse(`Row ${n + 2} has no name.`, "text");
    if (email && !isEmail(email)) refuse(`Row ${n + 2}: “${rawEmail.slice(0, 60)}” isn’t an email address.`, "text");
    if (rawPhone && (digits.length < 7 || digits.length > 15)) refuse(`Row ${n + 2}: the phone number needs 7 to 15 digits.`, "text");
    if (!email && !digits) refuse(`Row ${n + 2} needs an email or a phone number.`, "text");
    const website = clean(get("website"), 200) || null;
    const company = clean(get("company"), 200) || (email ? email.split("@")[1] : "") || "Independent";
    return { name, email, phone: digits ? (rawPhone.trim().startsWith("+") ? "+" + digits : digits) : null, company, title: clean(get("title"), 120), website };
  });
}

const Input = z.object({
  text: z.string().max(400_000, "That’s too much to paste at once. Import up to 500 people at a time."),
  source: z.enum(["import", "ads"]).default("import"),
  /** The research experiment behind the ad these leads came from (checked by the caller against the business's ads). */
  experimentId: z.string().uuid().nullable().optional(),
}).strict();

/**
 * Imports pasted people as leads owned by the person importing (sales.workspace: owner or salesperson). Opted-out and
 * do-not-contact people are skipped, as are duplicates. Leads from an ad (owner only) carry its experiment for Learning.
 */
export function importLeads(actor: Actor, meta: Meta, input: z.input<typeof Input>): Promise<Result<ImportSummary>> {
  return run(actor, "sales.workspace", async (c) => {
    const p = Input.parse(input ?? {});
    if (p.source === "ads" && !c.isOwner) refuse("Only the owner can tie imported leads to an ad.");
    if (p.source === "ads" && !p.experimentId) refuse("Choose the ad these leads came from.", "launchId");
    await writable(c);
    const people = parsePeople(p.text);
    // Every lookup and write below is one query for the whole paste, not one per person: an import of 500 people used to
    // cost about 3,000 round trips to the database (speed sweep 2026-12-07) and now costs about eight.
    const blocked = new Set((await c.q.query<{ v: string }>("select lower(value::text) v from sales.suppressions where tenant_id = $1", [c.tenantId])).rows.map((r) => r.v));
    const optedOut = await optedOutPeople(c.q, people.map((x) => ({ email: x.email, phone: x.phone })));
    const phone10 = (ph: string | null) => (ph ? ph.replace(/\D/g, "").slice(-10) : null);
    // People the business already has, by email or the last ten digits of their phone.
    const emails = [...new Set(people.map((x) => x.email).filter((e): e is string => !!e))];
    const phones = [...new Set(people.map((x) => phone10(x.phone)).filter((ph): ph is string => !!ph))];
    const known = (await c.q.query<{ id: string; email: string | null; p10: string | null; has_lead: boolean }>(`select ct.id, lower(ct.email) email,
        nullif(right(regexp_replace(coalesce(ct.phone, ''), '\\D', '', 'g'), 10), '') p10, exists (select 1 from sales.leads l where l.contact_id = ct.id) has_lead
      from sales.contacts ct where ct.tenant_id = $1 and ((ct.email is not null and lower(ct.email) = any($2::text[]))
        or (cardinality($3::text[]) > 0 and right(regexp_replace(coalesce(ct.phone, ''), '\\D', '', 'g'), 10) = any($3::text[])))`,
      [c.tenantId, emails, phones])).rows;
    const byEmail = new Map<string, { id: string }>(), byPhone = new Map<string, { id: string }>();
    const hasLead = new Set(known.filter((k) => k.has_lead).map((k) => k.id));
    for (const k of known) { if (k.email && !byEmail.has(k.email)) byEmail.set(k.email, k); if (k.p10 && !byPhone.has(k.p10)) byPhone.set(k.p10, k); }

    const seen = new Set<string>();
    const out: ImportSummary = { created: 0, skipped: { optedOut: 0, duplicate: 0, alreadyLead: 0 }, leadIds: [] };
    type Plan = { person: ImportPerson; key: string; companyRef: string; contactId: string | null };
    const plans: Plan[] = [];
    people.forEach((person, i) => {
      const key = person.email ?? `phone:${phone10(person.phone)}`;
      if (seen.has(key)) { out.skipped.duplicate++; return; }
      seen.add(key);
      const domain = person.email?.split("@")[1] ?? null;
      if ((person.email && (blocked.has(person.email) || blocked.has(domain!) || blocked.has("@" + domain))) || optedOut.has(i)) { out.skipped.optedOut++; return; }
      const existing = (person.email ? byEmail.get(person.email) : undefined) ?? (person.phone ? byPhone.get(phone10(person.phone)!) : undefined);
      if (existing && hasLead.has(existing.id)) { out.skipped.alreadyLead++; return; }
      // Two rows matching one existing contact (one by email, one by phone) make one lead, as before.
      if (existing) hasLead.add(existing.id);
      plans.push({ person, key, companyRef: "own:" + sha(person.company.toLowerCase()), contactId: existing?.id ?? null });
    });

    if (plans.length) {
      // Companies: one row per name (the last spelling wins, the first website is kept, as row-by-row did).
      const companies = new Map<string, { name: string; website: string | null }>();
      for (const pl of plans) companies.set(pl.companyRef, { name: pl.person.company, website: companies.get(pl.companyRef)?.website ?? pl.person.website });
      const refs = [...companies.keys()];
      const companyId = new Map((await c.q.query<{ id: string; ref: string }>(`insert into sales.companies(tenant_id, ref, name, industry, website, source)
          select $1, x.ref, x.name, '', x.website, 'own' from unnest($2::text[], $3::text[], $4::text[]) as x(ref, name, website)
          on conflict (tenant_id, ref) do update set name = excluded.name returning id, ref`,
        [c.tenantId, refs, refs.map((r) => companies.get(r)!.name), refs.map((r) => companies.get(r)!.website)])).rows.map((r) => [r.ref, r.id]));
      // New contacts, already revealed (it's the business's own data, never charged).
      const fresh = plans.filter((pl) => !pl.contactId);
      if (fresh.length) {
        const made = new Map((await c.q.query<{ id: string; ref: string }>(`insert into sales.contacts(tenant_id, company_id, ref, name, title, email, email_masked, phone, phone_masked,
            phone_state, revealed_at, revealed_by, source)
          select $1, x.company_id, x.ref, x.name, x.title, x.email, x.email_masked, x.phone, x.phone_masked, x.phone_state, now(), $2, 'own'
          from unnest($3::uuid[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[], $11::text[])
            as x(company_id, ref, name, title, email, email_masked, phone, phone_masked, phone_state)
          returning id, ref`,
          [c.tenantId, c.userId, fresh.map((pl) => companyId.get(pl.companyRef)), fresh.map((pl) => "own:" + sha(pl.key)), fresh.map((pl) => pl.person.name),
            fresh.map((pl) => pl.person.title), fresh.map((pl) => pl.person.email), fresh.map((pl) => (pl.person.email ? maskEmail(pl.person.email) : null)),
            fresh.map((pl) => pl.person.phone), fresh.map((pl) => (pl.person.phone ? maskPhone(pl.person.phone) : null)), fresh.map((pl) => (pl.person.phone ? "ok" : null))])).rows
          .map((r) => [r.ref, r.id]));
        for (const pl of fresh) pl.contactId = made.get("own:" + sha(pl.key))!;
      }
      const leads = new Map((await c.q.query<{ id: string; contact_id: string }>(`insert into sales.leads(tenant_id, contact_id, company_id, owner_id, source, experiment_id)
          select $1, x.contact_id, x.company_id, $2, $3, $4 from unnest($5::uuid[], $6::uuid[]) with ordinality as x(contact_id, company_id, n) order by x.n
          returning id, contact_id`,
        [c.tenantId, c.userId, p.source, p.source === "ads" ? p.experimentId : null, plans.map((pl) => pl.contactId), plans.map((pl) => companyId.get(pl.companyRef))])).rows
        .map((r) => [r.contact_id, r.id]));
      out.leadIds = plans.map((pl) => leads.get(pl.contactId!)!);
      out.created = out.leadIds.length;
      await publishMany(c.q, out.leadIds.map((leadId) => ({ type: "lead.created" as const, payload: { leadId, source: p.source } })));
    }
    await audit(c.q, { action: "leads.imported", targetType: "lead_import", ip: meta.ip, userAgent: meta.userAgent, metadata: {
      label: `Imported ${out.created} ${out.created === 1 ? "lead" : "leads"}${p.source === "ads" ? " from an ad" : ""}`, created: out.created, ...out.skipped, source: p.source } });
    const skipped = out.skipped.optedOut + out.skipped.duplicate + out.skipped.alreadyLead;
    return ok(out, `${out.created} ${out.created === 1 ? "lead" : "leads"} added${skipped ? `, ${skipped} skipped` : ""}.`);
  });
}
