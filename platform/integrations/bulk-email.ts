/**
 * Email newsletters through whichever bulk email providers are switched on (BetaSMS spec phase 5b), in the order the
 * console lists them: the first that takes an email carries it; one that fails is skipped and the next is tried
 * (owner's rule: every capability supports multiple providers). Calls go through the runtime (rate limits, retries,
 * breaker, call log). Outside production with no provider on, the demo adapter takes them; in production with none
 * on, EmailUnavailable says so honestly rather than pretending an email was sent. Platform email (Resend, mail.ts) is
 * never used here.
 *
 * The provider key comes back to the caller but is never shown to a business: only the console names providers.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";
import { getAdapter, listAdapters, mockFor, resolve, servesTenant } from "./catalog";
import { ProviderError, runProviderJob } from "./runtime";
import type { BulkEmail } from "./ports";

/** No bulk email provider can take email for this business right now: try again on a later run. */
export class EmailUnavailable extends Error {
  constructor() { super("Email newsletters aren’t available right now. Try again later."); }
}
/** Every provider refused this one address for good (it is malformed or the provider won't send to it). */
export class EmailRefused extends Error {}

/** The demo adapter's key on our records. */
export const EMAIL_DEMO = "mock";

async function ctxOf(q: Queryable): Promise<{ tenantId: string | null; userId: string | null }> {
  const r = (await q.query<{ t: string | null; u: string | null }>("select app.current_tenant() t, app.current_user_id() u")).rows[0];
  return { tenantId: r?.t ?? null, userId: r?.u ?? null };
}

function providersFor(tenantId: string | null): string[] {
  return listAdapters().filter((d) => d.ports.bulk_email && resolve("bulk_email", d.key) && servesTenant(d.key, tenantId)).map((d) => d.key);
}

/** Whether newsletters can go out for the business in this transaction (a live provider, or demo mode outside production). */
export async function emailOn(q: Queryable): Promise<boolean> {
  return providersFor((await ctxOf(q)).tenantId).length > 0 || process.env.NODE_ENV !== "production";
}

/** Sends one email on the first provider that takes it. Returns the provider's id and our key for that provider. */
export async function sendBulkEmail(q: Queryable, email: BulkEmail): Promise<{ providerRef: string; via: string }> {
  const ctx = await ctxOf(q);
  const keys = providersFor(ctx.tenantId);
  if (!keys.length) {
    if (process.env.NODE_ENV === "production") throw new EmailUnavailable();
    try { return { providerRef: (await mockFor("bulk_email").sendEmail(email, { signal: new AbortController().signal })).value.providerRef, via: EMAIL_DEMO }; }
    catch (e) { if (e instanceof ProviderError) throw new EmailRefused(e.message); throw e; }
  }
  let refused = 0;
  for (const key of keys) {
    const a = resolve("bulk_email", key)!;
    const cents = getAdapter(key)?.creditCents ?? 0;
    try {
      // Never the address or the content in the call log.
      const m = await runProviderJob(key, ctx, "sendEmail", {}, (signal) => a.sendEmail(email, { signal }), (x) => ({ credits: 0, costCents: x.units * cents }));
      return { providerRef: m.value.providerRef, via: key };
    } catch (e) {
      if (!(e instanceof ProviderError)) throw e;
      if (e.kind === "bad_request") refused++;
    }
  }
  // Every provider refused the address itself: it won't go on a later run either.
  if (refused === keys.length) throw new EmailRefused("Every provider refused this address.");
  throw new EmailUnavailable();
}
