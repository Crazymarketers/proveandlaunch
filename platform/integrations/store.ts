/**
 * The normalised store: provider records kept per business, checked before any provider is called (Rule 3), and only
 * for providers whose terms allow keeping their data (terms.ts). No provider allows sharing, so nothing here is ever
 * read across businesses: every query runs in the business's own context and RLS enforces it.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";
import { hashSubject } from "@/platform/privacy";
import type { Company, Contact } from "./models";
import { termsFor } from "./terms";

/** What a stored record is. */
export type Kind = "company" | "contact";
type Row = { source: string; data: Company | Contact; retrieved_at: Date; last_verified_at: Date | null };

/** Saves (or refreshes) a record for the current business. Does nothing when the source's terms don't allow keeping it. */
export async function storeRecord(q: Queryable, kind: Kind, rec: Company | Contact): Promise<boolean> {
  if (!termsFor(rec.source).cacheAllowed) return false;
  const c = kind === "contact" ? (rec as Contact) : null;
  await q.query(`insert into integrations.records(tenant_id, kind, source, external_id, data, email_hash, phone_hash, retrieved_at, last_verified_at)
    values (app.current_tenant(), $1, $2, $3, $4, $5, $6, $7, $8)
    on conflict (tenant_id, kind, source, external_id) do update set data = excluded.data, email_hash = excluded.email_hash, phone_hash = excluded.phone_hash,
      retrieved_at = excluded.retrieved_at, last_verified_at = excluded.last_verified_at`,
    [kind, rec.source, rec.ref, JSON.stringify(rec), c?.email ? hashSubject("email", c.email) : null, c?.phone ? hashSubject("phone", c.phone) : null,
      rec.retrievedAt, rec.lastVerifiedAt]);
  return true;
}

/**
 * The current business's newest record for a provider id. With maxAgeDays, only one retrieved within that many days
 * (null = any age, for when every provider is down). Records from sources whose terms no longer allow keeping are skipped.
 */
export async function findStored(q: Queryable, kind: Kind, externalId: string, maxAgeDays: number | null,
  prefer?: (r: Company | Contact) => boolean): Promise<Company | Contact | null> {
  const rows = (await q.query<Row>(`select source, data, retrieved_at, last_verified_at from integrations.records where kind = $1 and external_id = $2
    and ($3::int is null or retrieved_at > now() - make_interval(days => $3)) order by retrieved_at desc limit 5`, [kind, externalId, maxAgeDays])).rows;
  const allowed = rows.filter((x) => termsFor(x.source).cacheAllowed);
  // `prefer`: the newest record that has what the caller needs (e.g. an email), else the newest.
  const r = (prefer && allowed.find((x) => prefer(x.data))) || allowed[0];
  return r ? { ...r.data, source: r.source, retrievedAt: r.retrieved_at.toISOString(), lastVerifiedAt: r.last_verified_at?.toISOString() ?? null } : null;
}

/**
 * Deletion on request: removes every stored record matching the privacy fingerprints, in every business, and the links
 * to provider ids for that person, so later provider events about them are ignored. Platform transaction.
 */
export async function eraseSubjects(q: Queryable, hashes: string[]): Promise<number> {
  if (!hashes.length) return 0;
  await q.query("delete from integrations.external_refs where subject_hashes && $1::text[]", [hashes]);
  await q.query(`delete from integrations.phone_requests r using integrations.records c where c.kind = 'contact' and c.tenant_id = r.tenant_id
    and c.external_id = r.contact_ref and (c.email_hash = any($1::text[]) or c.phone_hash = any($1::text[]))`, [hashes]);
  // The platform email log keeps only a fingerprint and domain, but erasure removes the link too (platform rows; a no-op from a business's context).
  await q.query("delete from integrations.mail_messages where recipient_hash = any($1::text[])", [hashes]);
  // Mailbox sends and replies keep only a fingerprint of the prospect's address; erasure removes those rows too.
  await q.query("delete from integrations.mailbox_messages where recipient_hash = any($1::text[])", [hashes]);
  return (await q.query("delete from integrations.records where email_hash = any($1::text[]) or phone_hash = any($1::text[])", [hashes])).rowCount ?? 0;
}
