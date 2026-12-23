/**
 * The one call path for every contract. It reads which providers the business's route names for the work, tries each
 * live one that offers the operation as a job (rate limit, timeout, retries with backoff, breaker — see runtime.ts),
 * moves to the next when one fails or is paused, then to the caller's fallback (stored data), and only then gives up.
 * With no live provider on the route, the demo adapter answers, so the app runs with no keys.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";
import { getAdapter, isSwitchedOn, listAdapters, mockFor, resolve, servesTenant, supports } from "./catalog";
import { accessToken, accountRejected, hasActiveConnection, platformAccess } from "./connections";
import { userAccessToken } from "./user-connections";
import { ProviderUnavailable } from "./contract";
import { ProviderError } from "./errors";
import { Unsupported, type CallOpts, type OpsOf, type Port, type PortImpl, type PlatformAccount } from "./ports";
import { asPlatform, runProviderJob, type Bill, type CallCtx } from "./runtime";

type Fn<P extends Port, O extends OpsOf<P>> = NonNullable<PortImpl<P>[O]> extends (...a: infer A) => infer R ? { args: A; ret: Awaited<R> } : never;
/** The operation's arguments without the trailing CallOpts. */
export type Args<P extends Port, O extends OpsOf<P>> = Fn<P, O>["args"] extends [...infer Head, CallOpts] ? Head : never;
/** What an operation on a port returns. */
export type Result<P extends Port, O extends OpsOf<P>> = Fn<P, O>["ret"];
/** Where an answer came from: a live provider, stored data, or the demo adapter. */
export type ServedFrom = "provider" | "store" | "mock";
/** An answer with the provider and source it came from (provider names stay server-side). */
export type Invoked<T> = { value: T; providerKey: string; servedFrom: ServedFrom };

/** Options for one call: stored-data fallback and the like. */
export type InvokeOpts<T> = {
  /** Stored data to use when every provider failed. Return null when there is none. */
  fallback?: () => Promise<T | null>;
  /** What the call costs: the provider's own credits used → our cost, and the credits charged to the business. */
  bill?: (r: T, creditCents: number) => Bill;
  /** What to record on the job row. Never personal data. */
  payload?: Record<string, unknown>;
  /** Use only this provider (the one that holds the record, e.g. the prospect we pushed). "mock" = the demo adapter. */
  only?: string;
  /**
   * A token this module already fetched for the call: the company email account sending as one person (company-mail.ts).
   * Only ever set inside platform/integrations (invoke isn't exported from the facade); it replaces the ownership lookup.
   */
  token?: string;
};

/** Which routing choice serves each contract (and data operation). */
export function capabilityFor(port: Port, op: string): string {
  if (port === "data") return op === "getSignals" ? "sig" : "con";
  return port === "outreach" ? "out" : port === "calling" ? "voice" : port === "mailbox" ? "mbx" : port === "credentials" ? "cred" : port === "discussions" ? "dis" : port === "voice_broadcast" ? "vbc" : port === "bulk_email" ? "bem" : port === "bills" ? "bil" : port === "ussd" ? "uss" : port === "number_lookup" ? "nlk" : "cal";
}

/** "Apollo → Lusha", "TheirStack + Trigify", "Apollo only", "Customer RingCentral" → registry keys in order. */
export function parseRoute(choice: string | null): string[] {
  return (choice ?? "").split(/→|\+/).map((s) => s.replace(/ only$/i, "").replace(/^Customer /i, "").trim()).filter((s) => s && s !== "Off");
}

/** Provider keys to try for an operation, in the routing order the super admin set. */
export async function routeFor(q: Queryable, port: Port, op: string): Promise<string[]> {
  const chosen = parseRoute((await q.query<{ c: string | null }>("select integrations.route_for($1) c", [capabilityFor(port, op)])).rows[0]?.c ?? null);
  // Email sequences run on the sequencer the business connected (or the platform account lent to it) unless the console
  // set a route: every switched-on business-owned sequencer adapter, tried in turn; with none switched on, demo data.
  // Calling defaults to the platform's voice account when the console set no route (a business's own phone system is
  // recorded through the facade, not routed).
  if (port === "calling" && !chosen.length) return ["Telnyx"];
  // Credentials: the registry answers who someone is; the exclusion facade asks each list in turn (credentials.ts).
  if (port === "credentials" && !chosen.length) return op === "lookupProvider" ? ["NPIRegistry"] : ["OIGExclusions", "SAMExclusions"];
  if (port === "outreach" && !chosen.length) return listAdapters().filter((d) => d.key !== "mock" && d.ownership === "tenant" && d.ports.outreach && isSwitchedOn(d)).map((d) => d.key);
  return chosen;
}

/** The business and user the current transaction acts for. */
export async function callerOf(q: Queryable): Promise<CallCtx & { tenantId: string }> {
  const r = (await q.query<{ t: string | null; u: string | null }>("select app.current_tenant() t, app.current_user_id() u")).rows[0];
  if (!r?.t) throw new Error("Provider calls need a business context");
  return { tenantId: r.t, userId: r.u };
}

/**
 * Calls an operation through routing: each provider in order (with retries, rate limits and the circuit breaker),
 * then stored data, then the demo adapter.
 */
export async function invoke<P extends Port, O extends OpsOf<P>>(q: Queryable, port: P, op: O, args: Args<P, O>,
  opts: InvokeOpts<Result<P, O>> = {}): Promise<Invoked<Result<P, O>>> {
  type T = Result<P, O>;
  const call = (impl: PortImpl<P>, o: CallOpts) => (impl[op] as unknown as (...a: unknown[]) => Promise<T>)(...(args as unknown[]), o);
  const route = opts.only ? [opts.only] : await routeFor(q, port, op);
  const has = (impl: PortImpl<P> | null) => !!impl && typeof (impl as unknown as Record<string, unknown>)[op] === "function";
  let keys = route.filter((k) => k !== "mock" && supports(k, port, op) && has(resolve(port, k)));
  // Some providers may serve only named businesses (catalog tenantsEnv); the rest get the next provider or the demo data.
  if (keys.some((k) => getAdapter(k)?.tenantsEnv)) {
    const t = (await q.query<{ t: string | null }>("select app.current_tenant() t")).rows[0]?.t ?? null;
    keys = keys.filter((k) => servesTenant(k, t));
  }
  if (!keys.length) {
    if (!has(mockFor(port))) throw new Unsupported(op);
    return { value: await call(mockFor(port), { signal: new AbortController().signal }), providerKey: "mock", servedFrom: "mock" };
  }

  const ctx = await callerOf(q);
  let lastError: ProviderError | null = null;
  for (const key of keys) {
    const def = getAdapter(key)!;
    const impl = resolve(port, key)!;
    let token: string | undefined;
    let account: PlatformAccount | undefined;
    if (opts.token) {
      token = opts.token;
    } else if (def.ownership === "user") {
      // The person's own account (e.g. a rep's RingCentral). Not connected → try the next provider on the route.
      try { token = await userAccessToken(q, key); } catch (e) { if (e instanceof ProviderError) continue; throw e; }
    } else if (def.ownership === "tenant") {
      // The business's own account first; else the platform account the super admin lent it, if the provider allows that.
      const lent = def.platformAccount && !(await hasActiveConnection(q, key)) ? await platformAccess(q, key) : null;
      if (lent) account = lent;
      else try { token = await accessToken(q, key); } catch (e) { if (e instanceof ProviderError) continue; throw e; }
    }
    try {
      const value = await runProviderJob(key, ctx, op, opts.payload ?? {}, (signal) => call(impl, { signal, token, account }),
        (r) => opts.bill?.(r, def.creditCents) ?? { credits: 0, costCents: 0 }, { accountScoped: !!token });
      return { value, providerKey: key, servedFrom: "provider" };
    } catch (e) {
      if (!(e instanceof ProviderError)) throw e;
      if (e.kind === "auth" && token && !opts.token) await accountRejected(q, key);
      lastError = e;
    }
  }
  const stored = opts.fallback ? await opts.fallback() : null;
  if (stored !== null && stored !== undefined) return { value: stored, providerKey: keys[0], servedFrom: "store" };
  // A request the provider refused as wrong (a sequence that no longer exists) is the caller's to explain, not an outage.
  if (port === "outreach" && lastError?.kind === "bad_request") throw lastError;
  // A person's own mailbox refusing their sign-in (they must reconnect) or the message (a bad recipient) is theirs to fix, not an outage.
  if (port === "mailbox" && (lastError?.kind === "bad_request" || lastError?.kind === "auth")) throw lastError;
  throw new ProviderUnavailable(op);
}

/** Work nobody waits on (activity sync, fetching a recording): queued as a job, run by the scheduler, retried later. */
export async function queueWork(q: Queryable, j: { port: Port; op: string; providerKey: string; payload: Record<string, unknown> }): Promise<void> {
  const ctx = await callerOf(q);
  await asPlatform((pq) => pq.query(`insert into integrations.jobs(tenant_id, user_id, provider_key, operation, payload) values ($1,$2,$3,$4,$5)`,
    [ctx.tenantId, ctx.userId, j.providerKey, `${j.port}.${j.op}`.slice(0, 40), JSON.stringify({ ...j.payload, tenantId: ctx.tenantId })]));
}
