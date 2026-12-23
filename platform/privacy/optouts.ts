/**
 * What other modules use, inside their own business transaction. A business can ask whether someone it already
 * knows has opted out, and can add someone; it can never list the shared opt-out list or take anyone off it.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";
import { optOutArgs, subjects, type Subject } from "./subject";

/** Whether this email or phone is on the shared opt-out list. */
export async function isOptedOut(q: Queryable, p: { email?: string | null; phone?: string | null }): Promise<boolean> {
  const { items } = subjects(p);
  if (!items.length) return false;
  return (await matching(q, items)).size > 0;
}

/**
 * Positions (0-based) of the subjects on the list, by the rule in privacy.opted_out_subjects (migration 0084): same
 * fingerprint, or same last 10 digits unless both sides have a country code and the codes differ. Up to 500 a call.
 */
async function matching(q: Queryable, items: Subject[]): Promise<Set<number>> {
  const rows = (await q.query<{ i: number }>("select privacy.opted_out_subjects($1::text[], $2::text[], $3::text[]) i",
    [items.map((s) => s.exact), items.map((s) => s.loose), items.map((s) => s.cc)])).rows;
  return new Set(rows.map((r) => r.i - 1));
}

/**
 * The same check for a module that kept only the person's fingerprints (hashSubject), never their address. A phone's
 * stored fingerprint is its last 10 digits, so it matches every phone entry ending in them (blocks more, never less).
 */
export async function isOptedOutHashed(q: Queryable, hashes: string[]): Promise<boolean> {
  const hs = hashes.filter((h) => /^[0-9a-f]{64}$/.test(h));
  if (!hs.length) return false;
  return (await q.query("select privacy.opted_out($1::text[])", [hs])).rows.length > 0;
}

/** Which of these fingerprints are on the opt-out list (platform work, e.g. stopping sequences already running). Up to 500. */
export async function optedOutAmong(q: Queryable, hashes: string[]): Promise<Set<string>> {
  const hs = [...new Set(hashes.filter((h) => /^[0-9a-f]{64}$/.test(h)))].slice(0, 500);
  if (!hs.length) return new Set();
  return new Set((await q.query<{ h: string }>("select privacy.opted_out($1::text[]) h", [hs])).rows.map((r) => r.h));
}

/**
 * The same check as isOptedOut for many people at once (a lead import): which of them, by position in the list, are on
 * the opt-out list. One query per 500 fingerprints instead of one per person. Learns nothing more than isOptedOut would.
 */
export async function optedOutPeople(q: Queryable, people: { email?: string | null; phone?: string | null }[]): Promise<Set<number>> {
  const items: Subject[] = [], owner: number[] = [];
  people.forEach((p, i) => { for (const s of subjects(p).items) { items.push(s); owner.push(i); } });
  const out = new Set<number>();
  for (let k = 0; k < items.length; k += 500) {
    for (const j of await matching(q, items.slice(k, k + 500))) out.add(owner[k + j]);
  }
  return out;
}

/**
 * Records an opt-out from a business. Returns how many people were newly blocked (0 when already opted out). A number
 * with its + country code is stored with that code, so it doesn't block the same digits in another country; one
 * without is stored on its last 10 digits for every country. Pass numbers as written, never a guessed +1.
 */
export async function recordOptOut(q: Queryable, p: { email?: string | null; phone?: string | null; note?: string }): Promise<number> {
  let added = 0;
  for (const s of subjects(p).items) {
    const r = await q.query<{ ok: boolean }>("select privacy.record_opt_out_subject($1, $2, $3, $4, $5, $6) ok",
      [...optOutArgs(s), s.masked, (p.note ?? "").slice(0, 300)]);
    if (r.rows[0]?.ok) added++;
  }
  return added;
}
