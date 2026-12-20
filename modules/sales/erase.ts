/**
 * Deletion on request (Integration Rulebook 2), for the privacy module. Both run in a platform transaction and
 * match people by the privacy fingerprints (modules/privacy/subject.ts), never by name.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";

/** How many businesses and people a request would touch. Counts only. */
export async function countPeople(q: Queryable, hashes: string[]): Promise<{ businesses: number; people: number }> {
  const r = (await q.query<{ o_businesses: number; o_people: number }>("select * from sales.count_people($1::text[])", [hashes])).rows[0];
  return { businesses: r?.o_businesses ?? 0, people: r?.o_people ?? 0 };
}

/** Deletes the person's contact record, leads, activity, AI drafts, list entries and do-not-contact entries in every business. */
export async function erasePeople(q: Queryable, hashes: string[]): Promise<{ tenantId: string; people: number; leads: number }[]> {
  return (await q.query<{ o_tenant: string; o_people: number; o_leads: number }>("select * from sales.erase_people($1::text[])", [hashes])).rows
    .map((r) => ({ tenantId: r.o_tenant, people: r.o_people, leads: r.o_leads }));
}
