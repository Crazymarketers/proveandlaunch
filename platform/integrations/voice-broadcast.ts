/**
 * Voice SMS through whichever voice broadcast providers are switched on (BetaSMS spec phase 5), in the order the
 * console lists them: the first that takes a call carries it; one that fails or refuses is skipped and the next is
 * tried (owner's rule: every capability supports multiple providers). Calls go through the runtime (rate limits,
 * retries, breaker, call log). Outside production with no provider on, the demo adapter answers; in production with
 * none on, VoiceUnavailable says so honestly rather than pretending a call was made.
 *
 * The provider key comes back to the caller (messaging keeps it to ask for the outcome later) but is never shown to a
 * business: only the console names providers.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";
import { getAdapter, listAdapters, mockFor, resolve, servesTenant } from "./catalog";
import { ProviderError, runProviderJob } from "./runtime";
import type { VoiceCallAsk, VoiceCallStatus } from "./ports";

/** No voice provider can take calls for this business right now. */
export class VoiceUnavailable extends Error {
  constructor() { super("Voice SMS isn’t available right now. Nothing was charged for calls that didn’t go out; try again later."); }
}

/** The demo adapter's key on our records. */
export const VOICE_DEMO = "mock";

async function ctxOf(q: Queryable): Promise<{ tenantId: string | null; userId: string | null }> {
  const r = (await q.query<{ t: string | null; u: string | null }>("select app.current_tenant() t, app.current_user_id() u")).rows[0];
  return { tenantId: r?.t ?? null, userId: r?.u ?? null };
}

/** Keys of live voice providers that may serve this business, in registration order. */
function providersFor(tenantId: string | null): string[] {
  return listAdapters().filter((d) => d.ports.voice_broadcast && resolve("voice_broadcast", d.key) && servesTenant(d.key, tenantId)).map((d) => d.key);
}

/** Whether voice calls can go out for the business in this transaction (a live provider, or demo mode outside production). */
export async function voiceOn(q: Queryable): Promise<boolean> {
  return providersFor((await ctxOf(q)).tenantId).length > 0 || process.env.NODE_ENV !== "production";
}

/** Places one call on the first provider that takes it. Returns the provider's id and our key for that provider. */
export async function placeVoiceCall(q: Queryable, ask: VoiceCallAsk): Promise<{ providerRef: string; via: string }> {
  const ctx = await ctxOf(q);
  const keys = providersFor(ctx.tenantId);
  if (!keys.length) {
    if (process.env.NODE_ENV === "production") throw new VoiceUnavailable();
    return { providerRef: (await mockFor("voice_broadcast").placeCall(ask, { signal: new AbortController().signal })).value.providerRef, via: VOICE_DEMO };
  }
  for (const key of keys) {
    const a = resolve("voice_broadcast", key)!;
    const cents = getAdapter(key)?.creditCents ?? 0;
    try {
      // Never the number or the message in the call log: only its kind.
      const m = await runProviderJob(key, ctx, "placeCall", { audio: ask.audio.kind }, (signal) => a.placeCall(ask, { signal }), (x) => ({ credits: 0, costCents: x.units * cents }));
      return { providerRef: m.value.providerRef, via: key };
    } catch (e) { if (!(e instanceof ProviderError)) throw e; }
  }
  throw new VoiceUnavailable();
}

/** How a call went, from the provider that placed it. A provider that has gone away reads as still queued. */
export async function voiceCallStatus(q: Queryable, via: string, providerRef: string): Promise<VoiceCallStatus> {
  if (via === VOICE_DEMO) return (await mockFor("voice_broadcast").callStatus(providerRef, { signal: new AbortController().signal })).value;
  const a = resolve("voice_broadcast", via);
  if (!a) return { outcome: "queued", seconds: null };
  try {
    return (await runProviderJob(via, await ctxOf(q), "callStatus", {}, (signal) => a.callStatus(providerRef, { signal }))).value;
  } catch (e) { if (e instanceof ProviderError) return { outcome: "queued", seconds: null }; throw e; }
}
