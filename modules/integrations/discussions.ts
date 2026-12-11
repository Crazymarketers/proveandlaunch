import "server-only";
import type { Queryable } from "@/shared/db/client";
import { listAdapters, resolve, servesTenant, getAdapter } from "./catalog";
import { ProviderError, runProviderJob } from "./runtime";
import type { DiscussionAsk, DiscussionPost } from "./ports";

/**
 * Public discussion for research: every switched-on discussion adapter that may serve this business is asked each
 * question (official access only; see adapters/discussions.ts). Answers are merged, repeats dropped. A platform that
 * fails or refuses is skipped; the rest still answer. Calls go through the runtime (rate limits, retries, breaker, call
 * log and our cost); the business is not charged. Platform names never leave this module: posts carry a place.
 */

/** What came back: the posts, and how many platforms were asked and failed. */
export type DiscussionResult = { posts: DiscussionPost[]; platforms: number; failed: number };

/** Keys of discussion adapters that are switched on and may serve the business in this transaction's context. */
async function platformsFor(q: Queryable): Promise<string[]> {
  const t = (await q.query<{ t: string | null }>("select app.current_tenant() t")).rows[0]?.t ?? null;
  return listAdapters().filter((d) => d.ports.discussions && resolve("discussions", d.key) && servesTenant(d.key, t)).map((d) => d.key);
}

/** Whether any discussion platform is switched on for this business (the screens say "Basic mode" when none is). */
export async function discussionsOn(q: Queryable): Promise<boolean> {
  return (await platformsFor(q)).length > 0;
}

/** Asks every allowed platform each question (at most 8 questions, 25 posts each). Needs a business context. */
export async function searchDiscussions(q: Queryable, asks: DiscussionAsk[]): Promise<DiscussionResult> {
  const r = (await q.query<{ t: string | null; u: string | null }>("select app.current_tenant() t, app.current_user_id() u")).rows[0];
  if (!r?.t) throw new Error("Discussion searches need a business context");
  const ctx = { tenantId: r.t, userId: r.u };
  const keys = await platformsFor(q);
  const posts: DiscussionPost[] = [];
  const seen = new Set<string>();
  let failed = 0;
  for (const key of keys) {
    const a = resolve("discussions", key)!;
    const cents = getAdapter(key)?.creditCents ?? 0;
    let anyOk = false;
    for (const ask of asks.slice(0, 8)) {
      try {
        const m = await runProviderJob(key, ctx, "searchPosts", { query: ask.query.length, country: ask.country, language: ask.language },
          (signal) => a.searchPosts(ask, { signal }), (x) => ({ credits: 0, costCents: x.units * cents }));
        anyOk = true;
        for (const p of m.value) if (!seen.has(p.url)) { seen.add(p.url); posts.push(p); }
      } catch (e) { if (!(e instanceof ProviderError)) throw e; }
    }
    if (!anyOk) failed++;
  }
  return { posts, platforms: keys.length, failed };
}
