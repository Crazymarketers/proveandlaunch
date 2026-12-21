/**
 * ProveAndLaunch's own Company and Contact models. Every provider record passes through here before it is stored or
 * returned: provider data is untrusted, so text is stripped of control characters and markup, lengths are capped, and
 * a record that doesn't fit the model is refused.
 */
import { z } from "zod";
import { INDUSTRIES, SIGNALS, SIZE_BANDS, type CompanyHit, type ContactHit } from "./contract";

/** Where a record came from and when it was fetched and last verified. */
export type Provenance = { source: string; retrievedAt: string; lastVerifiedAt: string | null };
/** A company with where and when it came from. */
export type Company = CompanyHit & Provenance;
/** A contact with where and when it came from. */
export type Contact = ContactHit & { email: string | null; phone: string | null } & Provenance;

const text = (max: number) => z.string().transform((s) => s.replace(/<[^>]*>/g, "").replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, max));
const req = (max: number) => text(max).pipe(z.string().min(1));
const opt = (max: number) => text(max).nullish().transform((v) => v || null);
const EMAIL = /^[^\s@]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
const PHONE = /^\+?[0-9]{7,15}$/;

const CompanySchema = z.object({
  ref: req(200), name: req(200), industry: z.enum(INDUSTRIES), city: text(120).catch(""),
  staff: z.coerce.number().int().min(0).max(10_000_000).catch(0), sizeBand: z.enum(SIZE_BANDS).catch(SIZE_BANDS[0]),
  website: opt(253).catch(null), founded: z.number().int().min(1800).max(2100).nullish().catch(null).transform((v) => v ?? null),
  revenueBand: opt(40).catch(null), locations: opt(200).catch(null),
  signals: z.array(z.object({ kind: z.enum(SIGNALS), text: req(300), when: text(60) })).max(20).catch([]),
  peopleFound: z.coerce.number().int().min(0).max(100_000).catch(0),
});
const ContactSchema = z.object({
  ref: req(200), companyRef: text(200).catch(""), name: req(200), title: text(200).catch(""),
  emailMasked: opt(320).catch(null), phoneMasked: opt(40).catch(null),
  email: z.string().trim().toLowerCase().max(320).refine((e) => EMAIL.test(e)).nullish().catch(null).transform((v) => v ?? null),
  phone: z.string().trim().max(32).refine((p) => PHONE.test(p)).nullish().catch(null).transform((v) => v ?? null),
});

const stamp = (source: string, p?: Partial<Provenance>): Provenance => {
  const at = p?.retrievedAt ?? new Date().toISOString();
  return { source: source.slice(0, 60), retrievedAt: at, lastVerifiedAt: p?.lastVerifiedAt === undefined ? at : p.lastVerifiedAt };
};

/** Throws when the record doesn't fit the model. */
export function normaliseCompany(raw: unknown, source: string, p?: Partial<Provenance>): Company {
  return { ...(CompanySchema.parse(raw) as CompanyHit), ...stamp(source, p) };
}
/** Validates and cleans a provider's contact and stamps its provenance. */
export function normaliseContact(raw: unknown, source: string, p?: Partial<Provenance>): Contact {
  return { ...ContactSchema.parse(raw), ...stamp(source, p) };
}
/** The company as the prospect contract returns it (provenance travels separately). */
export const hitOf = (c: Company): CompanyHit => ({ ref: c.ref, name: c.name, industry: c.industry, city: c.city, staff: c.staff, sizeBand: c.sizeBand,
  website: c.website, founded: c.founded, revenueBand: c.revenueBand, locations: c.locations, signals: c.signals, peopleFound: c.peopleFound });
/** Keeps the records that fit, drops the rest. */
export function normaliseCompanies(rows: unknown[], source: string): Company[] {
  return rows.flatMap((r) => { try { return [normaliseCompany(r, source)]; } catch { return []; } });
}
