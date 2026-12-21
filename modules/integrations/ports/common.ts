/**
 * What every contract method receives: the job's abort signal (the runtime enforces the timeout through it) and,
 * for an account the business owns (their calendar, phone system or sequencer), its OAuth access token. The token is
 * read server-side from the encrypted store per call and never leaves the server.
 */
import { ProviderError } from "../errors";

/**
 * What every contract method receives: the job's abort signal and, for an account the business owns, its access
 * token.
 */
export type CallOpts = { signal: AbortSignal; token?: string; account?: PlatformAccount };
/** When the platform's own account serves a business: the provider's sub-account ("client") that holds that business's work. */
export type PlatformAccount = { clientId: string | null };
/** A provider's answer and how many of the provider's own credits it used (for cost tracking). */
export type Metered<T> = { value: T; units: number };

/** An integration contract: data, outreach, calling, calendar, mailbox, credentials, discussions, voice broadcasts, bulk email, bills, USSD or number lookup. */
export type Port = "data" | "outreach" | "calling" | "calendar" | "mailbox" | "credentials" | "discussions" | "voice_broadcast" | "bulk_email" | "bills" | "ussd" | "number_lookup";

/** Rate limit, timeout, retries and breaker settings for one provider. */
export type Limits = { perMinute: number; timeoutMs: number; maxAttempts: number; breakerAfter: number; coolDownMs: number; budgetMs: number;
  /**
   * One business's and one person's share of the provider's minute. A provider shared by every business (the AI models)
   * sets these so one business can't use up the shared window and lock everyone else out (finding S-115).
   */
  perTenantPerMinute?: number; perUserPerMinute?: number;
  /**
   * False when a timeout says more about the request than about the provider: an AI answer runs long because of what
   * it was asked to write, so one business's long requests must not open the breaker for every business (S-115).
   */
  timeoutsTrip?: boolean };

/** The adapter can't do this operation (the provider has no such feature). Routing skips it; never retried. */
export class Unsupported extends ProviderError {
  constructor(op: string) { super("unsupported", `Not supported: ${op}`); }
}
