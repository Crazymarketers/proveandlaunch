import { ProviderError } from "../errors";

/**
 * What every contract method receives: the job's abort signal (the runtime enforces the timeout through it) and,
 * for an account the business owns (their calendar, phone system or sequencer), its OAuth access token. The token is
 * read server-side from the encrypted store per call and never leaves the server.
 */
export type CallOpts = { signal: AbortSignal; token?: string; account?: PlatformAccount };
/** When the platform's own account serves a business: the provider's sub-account ("client") that holds that business's work. */
export type PlatformAccount = { clientId: string | null };
/** A provider's answer and how many of the provider's own credits it used (for cost tracking). */
export type Metered<T> = { value: T; units: number };

/** An integration contract: data, outreach, calling, calendar, mailbox, credentials or discussions. */
export type Port = "data" | "outreach" | "calling" | "calendar" | "mailbox" | "credentials" | "discussions";

/** Rate limit, timeout, retries and breaker settings for one provider. */
export type Limits = { perMinute: number; timeoutMs: number; maxAttempts: number; breakerAfter: number; coolDownMs: number; budgetMs: number };

/** The adapter can't do this operation (the provider has no such feature). Routing skips it; never retried. */
export class Unsupported extends ProviderError {
  constructor(op: string) { super("unsupported", `Not supported: ${op}`); }
}
