import "server-only";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Actor } from "@/modules/identity/permissions";
import { isEmail, isOptedOut, maskPhone, normalizeEmail } from "@/modules/privacy";
import { publish } from "@/shared/events/outbox";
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
const clean = (s: string | undefined, max: number) => (s ?? "").replace(/[\u0000-\u001F\u007F]/g, " ").replace(/^[=+\-@]+/, "").trim().slice(0, max);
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
    const blocked = new Set((await c.q.query<{ v: string }>("select lower(value::text) v from sales.suppressions where tenant_id = $1", [c.tenantId])).rows.map((r) => r.v));
    const seen = new Set<string>();
    const out: ImportSummary = { created: 0, skipped: { optedOut: 0, duplicate: 0, alreadyLead: 0 }, leadIds: [] };
    for (const person of people) {
      const key = person.email ?? `phone:${person.phone!.replace(/\D/g, "").slice(-10)}`;
      if (seen.has(key)) { out.skipped.duplicate++; continue; }
      seen.add(key);
      const domain = person.email?.split("@")[1] ?? null;
      if ((person.email && (blocked.has(person.email) || blocked.has(domain!) || blocked.has("@" + domain))) || (await isOptedOut(c.q, { email: person.email, phone: person.phone }))) {
        out.skipped.optedOut++; continue;
      }
      // Someone the business already has (by email or the last ten digits of their phone): don't make a second record.
      const existing = (await c.q.query<{ id: string; has_lead: boolean }>(`select ct.id, exists (select 1 from sales.leads l where l.contact_id = ct.id) has_lead
        from sales.contacts ct where ct.tenant_id = $1 and ((ct.email is not null and lower(ct.email) = $2) or ($3::text is not null and right(regexp_replace(coalesce(ct.phone, ''), '\\D', '', 'g'), 10) = $3))
        limit 1`, [c.tenantId, person.email, person.phone ? person.phone.replace(/\D/g, "").slice(-10) : null])).rows[0];
      if (existing?.has_lead) { out.skipped.alreadyLead++; continue; }
      const companyId = (await c.q.query<{ id: string }>(`insert into sales.companies(tenant_id, ref, name, industry, website, source)
        values ($1, $2, $3, '', $4, 'own') on conflict (tenant_id, ref) do update set name = excluded.name returning id`,
        [c.tenantId, "own:" + sha(person.company.toLowerCase()), person.company, person.website])).rows[0].id;
      const contactId = existing?.id ?? (await c.q.query<{ id: string }>(`insert into sales.contacts(tenant_id, company_id, ref, name, title, email, email_masked, phone, phone_masked,
        phone_state, revealed_at, revealed_by, source) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now(), $11, 'own') returning id`,
        [c.tenantId, companyId, "own:" + sha(key), person.name, person.title, person.email, person.email ? maskEmail(person.email) : null,
          person.phone, person.phone ? maskPhone(person.phone) : null, person.phone ? "ok" : null, c.userId])).rows[0].id;
      const leadId = (await c.q.query<{ id: string }>("insert into sales.leads(tenant_id, contact_id, company_id, owner_id, source, experiment_id) values ($1,$2,$3,$4,$5,$6) returning id",
        [c.tenantId, contactId, companyId, c.userId, p.source, p.source === "ads" ? p.experimentId : null])).rows[0].id;
      await publish(c.q, { type: "lead.created", payload: { leadId, source: p.source } });
      out.created++; out.leadIds.push(leadId);
    }
    await audit(c.q, { action: "leads.imported", targetType: "lead_import", ip: meta.ip, userAgent: meta.userAgent, metadata: {
      label: `Imported ${out.created} ${out.created === 1 ? "lead" : "leads"}${p.source === "ads" ? " from an ad" : ""}`, created: out.created, ...out.skipped, source: p.source } });
    const skipped = out.skipped.optedOut + out.skipped.duplicate + out.skipped.alreadyLead;
    return ok(out, `${out.created} ${out.created === 1 ? "lead" : "leads"} added${skipped ? `, ${skipped} skipped` : ""}.`);
  });
}
