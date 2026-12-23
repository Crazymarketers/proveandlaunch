/**
 * Where each module plugs in its part of a person's deletion. Privacy used to import sales, integrations and agents to
 * call their erase functions, while all three import privacy's opt-out helpers: an import loop, so a break on either
 * side could stop the other (review 2026-12-20, finding F-100, step 3). Now each of those modules registers its own
 * eraser here and privacy imports none of them.
 *
 * Deletion stays one transaction: every eraser runs inside the privacy module's platform transaction, so a person is
 * removed from everywhere or from nowhere. A deletion with a required eraser missing is refused before anything is
 * deleted, so a module that wasn't loaded can never leave a person's data behind without anyone knowing.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";

/** What an eraser removed in one business. `people` and `leads` are the counts the super admin sees. */
export type Erased = { tenantId: string; people?: number; leads?: number };

/** One module's part of deleting a person, matched by privacy fingerprints (./subject.ts), never by name. */
export type Eraser = {
  /** Deletes the person's rows this module owns, in every business. Runs in the privacy module's platform transaction. */
  erase(q: Queryable, hashes: string[]): Promise<Erased[]>;
  /** How many businesses and people a request would touch, for the console list before anything is deleted. */
  count?(q: Queryable, hashes: string[]): Promise<{ businesses: number; people: number }>;
};

/**
 * Every module that keeps personal data a person can ask us to delete. A new module that keeps such data is added here
 * and registers its eraser; until it does, deletion is refused (platform/tests/privacy/erasers.test.ts).
 */
export const REQUIRED_ERASERS = ["sales", "integrations", "agents"] as const;
/** A module name from REQUIRED_ERASERS. */
export type EraserName = (typeof REQUIRED_ERASERS)[number];

const erasers = new Map<EraserName, Eraser>();

/** A module registers its eraser when it loads. Returns a function that puts back what was there (for tests). */
export function registerEraser(name: EraserName, e: Eraser): () => void {
  const before = erasers.get(name);
  erasers.set(name, e);
  return () => { if (before) erasers.set(name, before); else erasers.delete(name); };
}

/** Tests use this to check a deletion with a missing module is refused. Returns a function that puts it back. */
export function dropEraser(name: EraserName): () => void {
  const before = erasers.get(name);
  erasers.delete(name);
  return () => { if (before) erasers.set(name, before); };
}

/** The modules whose eraser isn't registered yet. Empty when a deletion can run. */
export const missingErasers = (): EraserName[] => REQUIRED_ERASERS.filter((n) => !erasers.has(n));

/** Runs every eraser in this transaction and returns what each business lost. Throws if one is missing. */
export async function eraseEverywhere(q: Queryable, hashes: string[]): Promise<Erased[]> {
  const missing = missingErasers();
  if (missing.length) throw new Error(`Deletion can't run: no eraser for ${missing.join(", ")}`);
  const out: Erased[] = [];
  for (const n of REQUIRED_ERASERS) out.push(...(await erasers.get(n)!.erase(q, hashes)));
  return out;
}

/**
 * What a request would touch, from the erasers that can count. Null if an eraser is missing, so the list never
 * under-reports. People add up; businesses is the largest any one module reports, because the same business shows up
 * in several modules.
 */
export async function countEverywhere(q: Queryable, hashes: string[]): Promise<{ businesses: number; people: number } | null> {
  if (missingErasers().length) return null;
  let businesses = 0, people = 0;
  for (const n of REQUIRED_ERASERS) {
    const c = await erasers.get(n)!.count?.(q, hashes);
    if (c) { businesses = Math.max(businesses, c.businesses); people += c.people; }
  }
  return { businesses, people };
}
