/**
 * The adapter registry. Each provider is one adapter that implements one or more contracts (ports). The rest of
 * the app never sees this file: it calls the integrations facade, which asks here which adapter serves a call.
 * Adding a provider = write its adapter and register it here. Nothing else changes.
 */
import "server-only";
import { SYSTEM_USER_ID, withPlatform } from "@/shared/db/tenant";
import { decryptVault } from "@/shared/security/crypto";
import { ProviderError } from "./errors";
import type { LegState, Limits, Port, PortImpl } from "./ports";
import { workingCiphertext } from "./registry";
import { platformToken } from "./platform-oauth";
import { APOLLO_CREDIT_CENTS, apolloAdapter, type Http } from "./adapters/apollo";
import { LUSHA_CREDIT_CENTS, lushaAdapter } from "./adapters/lusha";
import { TREG_CREDIT_CENTS, tregAdapter } from "./adapters/treg";
import { THEIRSTACK_CREDIT_CENTS, theirstackAdapter } from "./adapters/theirstack";
import { blueskyAdapter, hackerNewsAdapter, redditAdapter, xAdapter, youTubeAdapter } from "./adapters/discussions";
import { mockData } from "./adapters/mock-data";
import { mockOutreach, mockWebhook } from "./adapters/mock-outreach";
import { mockCalling } from "./adapters/mock-calling";
import { mockVoiceBroadcast } from "./adapters/mock-voice-broadcast";
import { mockBulkEmail } from "./adapters/mock-bulk-email";
import { mockBillsProvider } from "./adapters/mock-bills";
import { mockUssdProvider } from "./adapters/mock-ussd";
import { mockNumberLookup } from "./adapters/mock-number-lookup";
import { mockCalendar } from "./adapters/mock-calendar";
import { mockMailbox } from "./adapters/mock-mailbox";
import { checkSamKey, leieAdapter, mockCredentials, nppesAdapter, samAdapter } from "./adapters/credential-sources";
import { GOOGLE_CALENDAR_KEY, GOOGLE_CLIENT_ID_ENV, GOOGLE_TOKEN_URL, googleCalendar, googleOAuth } from "./adapters/google-calendar";
import { MICROSOFT_CALENDAR_KEY, MICROSOFT_CLIENT_ID_ENV, MICROSOFT_SCOPES, microsoftCalendar, microsoftLogin, microsoftOAuth } from "./adapters/microsoft-calendar";
import { RC_CLIENT_ID_ENV, RC_KEY, RC_SERVER, rcHandshake, rcVerify, ringcentralCalling, ringcentralOAuth, type RcDeps } from "./adapters/ringcentral";
import { SALESHANDY_KEY, saleshandyAdapter, saleshandyWebhook } from "./adapters/saleshandy";
import { TELNYX_KEY, telnyxAdapter, telnyxCheckKey, telnyxWebhook } from "./adapters/telnyx";
import { RESEND_KEY, resendCheckKey, resendMailer, resendWebhook, type PlatformMailer } from "./adapters/resend";
import { checkOAuthClient } from "./adapters/oauth-check";
import { MAIL_FLAG } from "@/shared/mail/mailer";
import { GMAIL_KEY, gmail, gmailRequired, gmailScopes } from "./adapters/gmail";
import { OUTLOOK_KEY, OUTLOOK_REQUIRED, OUTLOOK_SCOPES, outlookMail } from "./adapters/outlook-mail";
import { GOOGLE_WORKSPACE_MAIL_KEY, MICROSOFT_365_MAIL_KEY } from "./adapters/company-mail";
import { IMAP_SMTP_KEY, imapSmtp } from "./adapters/imap-smtp";

/**
 * What an adapter gets to call its provider. apiKey() is the secret to send (a pasted key, or the access token from the
 * super admin's "Sign in with <partner>"); credential() also says which, for providers that send the two differently.
 */
export type Deps = { apiKey: () => Promise<string>; credential?: () => Promise<Credential>; http?: Http; sleep?: (ms: number) => Promise<void> };
/** The platform's secret for a provider and what it is: a pasted API key, or an OAuth access token from a sign-in. */
export type Credential = { kind: "key" | "bearer"; secret: string };

/** Kinds of webhook event an adapter can produce. */
export type WebhookKind = "call.completed" | "email.replied" | "prospect.unsubscribed" | "email.sent" | "email.opened" | "email.clicked" | "email.bounced"
  | "sequence.outcome_changed" | "sequence.finished"
  // Call control and texts on the platform's voice account (handled by telephony.ts, not published as they come).
  | "call.initiated" | "call.answered" | "call.hangup" | "call.speak_ended" | "call.recording_saved" | "call.transcribed" | "text.received" | "text.finalized"
  | "other";
/** A provider event in our own terms. `externalId` is the provider's id for the prospect or call. */
export type NormalizedWebhook = {
  eventId: string; kind: WebhookKind; externalId: string; at: string;
  detail: { threadId?: string; durationSec?: number; outcome?: string; email?: string; phone?: string; channel?: "email" | "sms" | "call"; step?: number;
    legId?: string; state?: LegState | null; hangupCause?: string; startedAt?: string; recordingId?: string; recordingUrl?: string; transcript?: string;
    from?: string; to?: string; text?: string; status?: string; direction?: "inbound" | "outbound" };
};
/** How a provider signs its webhooks and what its events mean. verify() runs on the raw body before anything is parsed. */
export type WebhookSpec = {
  verify(raw: string, headers: Headers, secret: string): boolean;
  parse(raw: string): NormalizedWebhook[];
  /** Providers that check an address before sending to it (RingCentral): headers to echo back, or null when this isn't that check. */
  handshake?(headers: Headers): Record<string, string> | null;
};
/** Everything the platform knows about one provider adapter: contracts, flag, limits, webhooks and OAuth. */
export type AdapterDef = {
  key: string;                       // matches integrations.providers.key
  /** The provider's name, shown only where a business connects its own account (Company settings) and in the console. */
  displayName?: string;
  version: string;
  /** Env flag that switches the live adapter on ("live"). null = always on (still needs a key or a connection). */
  flag: string | null;
  /**
   * platform: our key in the vault. tenant: each business connects its own account (OAuth token per business).
   * user: each person connects their own account (OAuth token per business and person; see user-connections.ts).
   */
  ownership: "platform" | "tenant" | "user";
  /** A business-owned adapter whose provider also lets the super admin lend the platform's own account (key in the vault). */
  platformAccount?: boolean;
  ports: { [P in Port]?: (d: Deps) => PortImpl<P> };
  /** Operations the provider doesn't offer; routing skips this adapter for them. */
  unsupported?: string[];
  limits: Limits;
  /** What one of the provider's own credits costs us, in cents. */
  creditCents: number;
  webhook?: WebhookSpec;
  /**
   * Env var listing the only businesses (tenant ids, comma-separated) this provider may serve, for providers whose
   * terms or our own decision limit them to some businesses. Unset or empty = it serves no business at all; "*" = every
   * business (only once a reseller or partner agreement allows it, recorded in terms.ts and the integration register).
   * Leave out for providers that may serve every business.
   */
  tenantsEnv?: string;
  /**
   * Platform email (account, security and billing messages only). Deliberately not a port: routing only ever picks
   * adapters by port, so an adapter that only sends platform email can never be chosen for sales outreach.
   */
  mail?: (d: Deps) => PlatformMailer;
  /** Accounts a business or a person connects: how to sign in (user accounts) and swap a refresh token for a new access token. */
  oauth?: OAuthSpec;
  /**
   * Checks a key pasted on the console with the provider, never spending credits, and returns a short plain note
   * (a balance, say). Throws ProviderError "auth" when the provider refuses it. Leave out to use the free default:
   * the data contract's sync() (balance and usage reads) or the outreach contract's listSequences().
   */
  checkKey?: (secret: string, signal: AbortSignal, http?: Http) => Promise<string>;
};

/** What a provider hands back after a sign-in or a refresh. External ids let webhooks find the connection. */
export type OAuthTokens = { accessToken: string; refreshToken?: string; expiresAt: Date; refreshExpiresAt?: Date; scopes?: string[];
  accountLabel?: string; externalAccountId?: string; externalUserId?: string };
/** How a business connects its own account with the provider (PKCE). */
export type OAuthSpec = {
  /** The provider's sign-in page (PKCE S256). Only for accounts people connect themselves. */
  authorizeUrl?(p: { state: string; codeChallenge: string; redirectUri: string }): string;
  /** Swaps the code from the sign-in redirect for tokens. */
  exchange?(p: { code: string; verifier: string; redirectUri: string }, signal: AbortSignal): Promise<OAuthTokens & { scopes: string[]; accountLabel: string }>;
  refresh(refreshToken: string, signal: AbortSignal): Promise<OAuthTokens>;
  /** Ends the provider-side session when someone disconnects. Best effort. */
  revoke?(token: string, signal: AbortSignal): Promise<void>;
  /** Scopes the feature needs; the sign-in is refused when one wasn't granted. */
  requiredScopes?: string[];
};

/** Rate limit, timeout, retries and circuit-breaker settings unless an adapter sets its own. */
export const DEFAULT_LIMITS: Limits = { perMinute: 60, timeoutMs: 8000, maxAttempts: 3, breakerAfter: 5, coolDownMs: 60_000, budgetMs: 15_000 };

const defs = new Map<string, AdapterDef>();
/** Registers a provider adapter once, at import time. */
export function registerAdapter(def: AdapterDef): void {
  if (defs.has(def.key)) throw new Error(`Adapter ${def.key} is already registered`);
  defs.set(def.key, def);
}
/** A registered adapter by key, or null. */
export const getAdapter = (key: string) => defs.get(key) ?? null;
/** Every registered adapter. */
export const listAdapters = () => [...defs.values()];
/** For tests: drop an adapter registered by the test. */
export function unregisterAdapter(key: string) { defs.delete(key); instances.clear(); }

let http: Http | undefined;
const instances = new Map<string, unknown>();
/** Tests and recorded fixtures replace the network here. */
export function setCatalogHttp(h?: Http) { http = h; instances.clear(); }
/** The test transport, when one is set (key checks outside the registry use it too). */
export const getCatalogHttp = () => http;

/** The pasted platform key, read from the vault per call and decrypted only in memory. */
const vaultKey = (key: string) => async () => {
  const c = await withPlatform({ userId: SYSTEM_USER_ID }, (q) => workingCiphertext(q, key));
  if (!c) throw new ProviderError("auth", "No key in the vault");
  return decryptVault(c);
};
/**
 * The platform's credential for a provider, per call: the super admin's "Sign in with <partner>" when it is active
 * (refreshed as needed, see platform-oauth.ts), otherwise the pasted key from the vault. The call during which a partner
 * refuses to renew the sign-in fails; later calls use the pasted key if there is one, while the console shows the sign-in
 * red ("Sign in again") and raises integration.connection_expired.
 */
const platformCredential = (key: string) => async (): Promise<Credential> => {
  const token = await platformToken(key);
  return token ? { kind: "bearer", secret: token } : { kind: "key", secret: await vaultKey(key)() };
};
/** What a platform adapter is built with: the credential, and the secret alone for adapters that send both the same way. */
const platformDeps = (key: string): Deps => { const credential = platformCredential(key); return { apiKey: async () => (await credential()).secret, credential, http }; };

/**
 * An OAuth app's credentials: the client id from the environment (it isn't secret, and is public in the sign-in URL),
 * the client secret from the vault under the provider's key, so only the super admin can set or rotate it.
 */
export async function oauthClient(providerKey: string, clientIdEnv: string): Promise<{ clientId: string; clientSecret: string }> {
  const clientId = process.env[clientIdEnv] ?? "";
  if (!clientId) throw new ProviderError("auth", `${clientIdEnv} is not set`);
  return { clientId, clientSecret: await vaultKey(providerKey)() };
}

/** Whether an adapter's env flag is "live" (or it has no flag). */
export const isSwitchedOn = (def: AdapterDef) => def.flag === null || process.env[def.flag] === "live";

/** The live adapter for a provider and contract, or null when it isn't registered, doesn't offer the contract, or is switched off. */
export function resolve<P extends Port>(port: P, key: string): PortImpl<P> | null {
  const def = defs.get(key);
  const make = def?.ports[port];
  if (!def || !make || !isSwitchedOn(def)) return null;
  const id = `${key}:${port}`;
  if (!instances.has(id)) instances.set(id, make(platformDeps(key)));
  return instances.get(id) as PortImpl<P>;
}

/** Whether this provider may serve this business (see AdapterDef.tenantsEnv). */
export function servesTenant(key: string, tenantId: string | null): boolean {
  const def = defs.get(key);
  if (!def?.tenantsEnv) return true;
  if (!tenantId) return false;
  const list = (process.env[def.tenantsEnv] ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  return list.includes("*") || list.includes(tenantId.toLowerCase());
}

/** The platform email sender for a provider, or null when it isn't registered, doesn't send platform email, or is switched off. */
export function resolveMail(key: string): PlatformMailer | null {
  const def = defs.get(key);
  if (!def?.mail || !isSwitchedOn(def)) return null;
  const id = `${key}:mail`;
  if (!instances.has(id)) instances.set(id, def.mail(platformDeps(key)));
  return instances.get(id) as PlatformMailer;
}

/** An instance with no platform key, for calls that carry a business's own key (checking it before it's saved). */
export function unbound<P extends Port>(port: P, key: string): PortImpl<P> | null {
  const make = defs.get(key)?.ports[port];
  return make ? make({ apiKey: async () => { throw new ProviderError("auth", "No platform key here"); }, http }) : null;
}

/**
 * Checks a key pasted on the console with the provider before it is saved, without the vault, the call log or the circuit
 * breaker (a refused key must not trip the breaker for the key already in use). Free: each check only reads the account.
 * Returns the provider's note on success; throws ProviderError (kind "auth" = refused, "unsupported" = nothing to check).
 */
export async function checkKeyWith(key: string, secret: string, signal: AbortSignal): Promise<string> {
  const def = defs.get(key);
  if (!def) throw new ProviderError("unsupported", "No adapter");
  if (def.checkKey) return def.checkKey(secret, signal, http);
  const deps: Deps = { apiKey: async () => secret, http };
  if (def.ports.data) return (await def.ports.data(deps).sync({ signal })).balanceLabel;
  if (def.ports.outreach) { const n = (await def.ports.outreach(deps).listSequences({ signal, token: secret })).length; return `Key works · ${n} sequence${n === 1 ? "" : "s"}`; }
  throw new ProviderError("unsupported", "Nothing to check");
}
/**
 * What to do when an OAuth app's client ID isn't in the environment yet: exactly where it goes. The secret can still be
 * saved now; it's checked once the client ID is there.
 */
export const missingClientId = (env: string) =>
  `Add ${env} (the app’s client ID) in Cloudflare first (Workers → proveandlaunch → Settings → Variables and secrets → Add, type Secret). Then check the secret again. You can still connect the secret now.`;
/** For OAuth apps: the client id comes from the environment, the secret being checked from the console. */
const appCheck = (provider: string, clientIdEnv: string, providerKey: string, tokenUrl: () => string, basic: boolean, extra?: Record<string, string>) =>
  async (secret: string, signal: AbortSignal, h?: Http) => {
    const clientId = (process.env[clientIdEnv] ?? "").trim();
    if (!clientId) throw new ProviderError("bad_request", missingClientId(clientIdEnv));
    const appUrl = (process.env.APP_URL ?? "").replace(/\/$/, "");
    return checkOAuthClient({ http: h ?? ((u, i) => fetch(u, i) as never), provider, tokenUrl: tokenUrl(), clientId, secret, basic, extra, signal, clientIdEnv,
      redirectUri: `${appUrl}/api/oauth/${encodeURIComponent(providerKey)}/callback` });
  };

/** Whether a provider offers an operation on a port. */
export function supports(key: string, port: Port, op: string): boolean {
  const def = defs.get(key);
  return !!def?.ports[port] && !(def.unsupported ?? []).includes(op);
}

/** The demo implementation of each port. */
/**
 * Discussions have no demo data on purpose: made-up posts presented as what real people said would mislead. With no
 * platform switched on, research says so and builds personas from the rest of the evidence.
 */
const mockDiscussions: PortImpl<"discussions"> = {
  async searchPosts() { return { value: [], units: 0 }; },
  async sync() { return { balance: null, balanceLabel: "Demo: no posts", rateLimitPct: null }; },
};
const MOCKS: { [P in Port]: PortImpl<P> } = { data: mockData, outreach: mockOutreach, calling: mockCalling, calendar: mockCalendar, mailbox: mockMailbox, credentials: mockCredentials, discussions: mockDiscussions, voice_broadcast: mockVoiceBroadcast, bulk_email: mockBulkEmail, bills: mockBillsProvider, ussd: mockUssdProvider, number_lookup: mockNumberLookup };
/** The demo implementation of a port. */
export const mockFor = <P extends Port>(port: P): PortImpl<P> => MOCKS[port];

// ---------- Registered providers ----------

/**
 * Apollo's caps (docs.apollo.io/reference/rate-limits, 2026-12-03) are per endpoint: search 200 a minute and 6,000 an hour,
 * enrichment 1,000 a minute. 90 a minute stays under the hourly search cap even when sustained (5,400 an hour); Apollo's
 * 429s with retry-after cover the rest.
 */
/*
 * Apollo, Lusha and Treg serve only the businesses named in APOLLO_TENANTS, LUSHA_TENANTS and TREG_TENANTS (Rulebook 1 and
 * terms.ts: their terms allow the owner's own internal use only until a partner or reseller agreement is signed, so
 * turning the adapter on must not hand their data to every business). Everyone else gets the next provider or demo data.
 */
registerAdapter({
  key: "Apollo", version: "1.2.0", flag: "APOLLO_ADAPTER", ownership: "platform", tenantsEnv: "APOLLO_TENANTS",
  ports: { data: (d) => apolloAdapter(d) }, unsupported: ["getSignals"],
  // Once Apollo approves our partner app, the super admin can sign in with Apollo instead of pasting the master key.
  limits: { perMinute: 90, timeoutMs: 8000, maxAttempts: 3, breakerAfter: 5, coolDownMs: 60_000, budgetMs: 15_000 },
  creditCents: APOLLO_CREDIT_CENTS,
});
/**
 * Lusha: the backup for people's emails and phones (route "Apollo → Lusha"). Lusha's per-minute cap depends on the plan
 * and is reported in its headers; 40 a minute stays under the lowest plan we have seen. Off until LUSHA_ADAPTER=live.
 */
registerAdapter({
  key: "Lusha", version: "1.0.0", flag: "LUSHA_ADAPTER", ownership: "platform", tenantsEnv: "LUSHA_TENANTS",
  ports: { data: (d) => lushaAdapter(d) }, unsupported: ["findCompanies", "findContacts", "enrichCompany", "getSignals"],
  limits: { perMinute: 40, timeoutMs: 8000, maxAttempts: 3, breakerAfter: 5, coolDownMs: 60_000, budgetMs: 15_000 },
  creditCents: LUSHA_CREDIT_CENTS,
});
/**
 * Treg: a marketplace that routes each question to the cheapest of many vendors. The last contact source (route
 * "Apollo → Lusha → treg"), the filler for company details Apollo leaves out, and research (news, social, trends).
 * A routed call can walk several vendors and async ones are polled by Treg for up to 60 s, so the timeout is longer;
 * an idempotency key makes the runtime's retry free. Off until TREG_ADAPTER=live. Key = a Treg team API key, on the console.
 */
registerAdapter({
  key: "treg", version: "1.0.0", flag: "TREG_ADAPTER", ownership: "platform", tenantsEnv: "TREG_TENANTS",
  ports: { data: (d) => tregAdapter(d) }, unsupported: ["findCompanies", "findContacts", "enrichCompany", "getSignals"],
  limits: { perMinute: 60, timeoutMs: 20_000, maxAttempts: 2, breakerAfter: 5, coolDownMs: 60_000, budgetMs: 30_000 },
  creditCents: TREG_CREDIT_CENTS,
});
/**
 * TheirStack: buying signals (hiring for a role, technologies in use, new job postings) and signal searches (route "sig").
 * Paid accounts may make 4 calls a second; 120 a minute keeps well under that. Company searches can take several
 * seconds, so the timeout is longer than for contact data. Off until THEIRSTACK_ADAPTER=live, and then it serves only the
 * businesses in THEIRSTACK_TENANTS (decision 2026-12-03: the owner's own business until TheirStack waives its
 * "Data from TheirStack" credit line in writing; see terms.ts).
 */
registerAdapter({
  key: "TheirStack", version: "1.0.0", flag: "THEIRSTACK_ADAPTER", ownership: "platform", tenantsEnv: "THEIRSTACK_TENANTS",
  ports: { data: (d) => theirstackAdapter(d) }, unsupported: ["findContacts", "enrichContact", "revealPhone", "pollPhone"],
  limits: { perMinute: 120, timeoutMs: 12_000, maxAttempts: 3, breakerAfter: 5, coolDownMs: 60_000, budgetMs: 25_000 },
  creditCents: THEIRSTACK_CREDIT_CENTS,
});
/**
 * Each business connects its own Saleshandy key (Company settings); the super admin may lend the platform account instead.
 * Saleshandy publishes no general rate limit (its enrichment API allows 30 a minute), so we stay well under a cautious cap
 * shared by every business. Imports are asynchronous, so a push gets a longer deadline.
 */
registerAdapter({
  key: SALESHANDY_KEY, displayName: "Saleshandy", version: "1.0.0", flag: "SALESHANDY_ADAPTER", ownership: "tenant", platformAccount: true,
  ports: { outreach: (d) => saleshandyAdapter(d) },
  limits: { perMinute: 120, timeoutMs: 12_000, maxAttempts: 3, breakerAfter: 5, coolDownMs: 60_000, budgetMs: 30_000 },
  creditCents: 0, webhook: saleshandyWebhook,
});
/**
 * Calling and texting on the platform's own voice account. Each business gets its own numbers, messaging profile and
 * browser phone logins on it; the business never sees the provider's name. Call control commands are small and
 * idempotent (each carries a command id), so a retry never dials twice.
 */
registerAdapter({
  key: TELNYX_KEY, version: "1.0.0", flag: "TELNYX_ADAPTER", ownership: "platform",
  ports: { calling: (d) => telnyxAdapter(d) }, unsupported: ["startCall", "endCall", "getRecording", "getTranscript"],
  limits: { perMinute: 600, timeoutMs: 10_000, maxAttempts: 3, breakerAfter: 8, coolDownMs: 60_000, budgetMs: 20_000 },
  creditCents: 0, webhook: telnyxWebhook, checkKey: (secret, signal, h) => telnyxCheckKey(secret, signal, h),
});
/**
 * Platform email (invites, codes, resets, security notices, receipts) on the platform's own account. No ports: it
 * can't serve sales outreach. Resend's default cap is 2 requests a second; we stay under it.
 */
registerAdapter({
  key: RESEND_KEY, version: "1.0.0", flag: MAIL_FLAG, ownership: "platform",
  ports: {}, mail: (d) => resendMailer(d),
  limits: { perMinute: 100, timeoutMs: 10_000, maxAttempts: 3, breakerAfter: 5, coolDownMs: 60_000, budgetMs: 20_000 },
  creditCents: 0, webhook: resendWebhook, checkKey: (secret, signal, h) => resendCheckKey(secret, signal, h),
});
registerAdapter({
  key: "mock", version: "1.0.0", flag: null, ownership: "platform",
  ports: { data: () => mockData, outreach: () => mockOutreach, calling: () => mockCalling, calendar: () => mockCalendar, mailbox: () => mockMailbox },
  limits: DEFAULT_LIMITS, creditCents: 0, webhook: mockWebhook,
});

// Each person's own calendar. Flags: GOOGLE_CALENDAR_ADAPTER / MICROSOFT_CALENDAR_ADAPTER = live. Client id from the env, client secret in the vault.
// Google's Calendar API allows 600 requests a minute per user and Graph about 10,000 per 10 minutes per app and mailbox; we stay far below both.
const liveHttp: Http = (url, init) => (http ?? ((u, i) => fetch(u, i) as never))(url, init);
const CALENDAR_LIMITS: Limits = { perMinute: 300, timeoutMs: 8000, maxAttempts: 3, breakerAfter: 5, coolDownMs: 60_000, budgetMs: 15_000 };
registerAdapter({
  key: GOOGLE_CALENDAR_KEY, version: "1.0.0", flag: "GOOGLE_CALENDAR_ADAPTER", ownership: "user",
  ports: { calendar: (d) => googleCalendar({ http: d.http }) }, unsupported: ["listAvailability"],
  limits: CALENDAR_LIMITS, creditCents: 0,
  oauth: googleOAuth({ clientIdEnv: GOOGLE_CLIENT_ID_ENV, client: () => oauthClient(GOOGLE_CALENDAR_KEY, GOOGLE_CLIENT_ID_ENV), http: liveHttp }),
  checkKey: appCheck("Google", GOOGLE_CLIENT_ID_ENV, GOOGLE_CALENDAR_KEY, () => GOOGLE_TOKEN_URL, false),
});
registerAdapter({
  key: MICROSOFT_CALENDAR_KEY, version: "1.0.0", flag: "MICROSOFT_CALENDAR_ADAPTER", ownership: "user",
  ports: { calendar: (d) => microsoftCalendar({ http: d.http }) }, unsupported: ["listAvailability"],
  limits: CALENDAR_LIMITS, creditCents: 0,
  oauth: microsoftOAuth({ clientIdEnv: MICROSOFT_CLIENT_ID_ENV, client: () => oauthClient(MICROSOFT_CALENDAR_KEY, MICROSOFT_CLIENT_ID_ENV), http: liveHttp }),
  checkKey: appCheck("Microsoft", MICROSOFT_CLIENT_ID_ENV, MICROSOFT_CALENDAR_KEY, () => `${microsoftLogin()}/token`, false, { scope: MICROSOFT_SCOPES.join(" ") }),
});
/**
 * RingCentral for businesses that already use it: each rep connects their own RingCentral user, so calls ring on their
 * own RingCentral phone and app. Per-person (ownership "user"), switched on by RINGCENTRAL_ADAPTER=live. The OAuth app's
 * client id is RINGCENTRAL_CLIENT_ID; its client secret is kept in the vault under "RingCentral" (super admin only).
 * Limits are per rep and app at RingCentral (RingOut is in the Heavy group, 10 a minute per rep); ours is the app-wide cap.
 */
const rcServer = () => { const v = process.env.RINGCENTRAL_SERVER_URL ?? ""; return /^https:\/\/[a-z0-9.-]+\.ringcentral\.com$/.test(v) ? v : RC_SERVER; };
/** The RingCentral adapter's dependencies. */
export const rcDeps = (): RcDeps => ({ http: http ?? ((url, init) => fetch(url, init)), client: () => oauthClient(RC_KEY, RC_CLIENT_ID_ENV), server: rcServer() });
const rcOAuth = () => ringcentralOAuth(rcDeps(), () => process.env[RC_CLIENT_ID_ENV] ?? "");
registerAdapter({
  key: RC_KEY, version: "1.0.0", flag: "RINGCENTRAL_ADAPTER", ownership: "user",
  ports: { calling: () => ringcentralCalling(rcDeps()) }, unsupported: ["sendText"],
  limits: { perMinute: 300, timeoutMs: 8000, maxAttempts: 2, breakerAfter: 8, coolDownMs: 60_000, budgetMs: 12_000 },
  creditCents: 0,
  webhook: { verify: rcVerify, parse: () => [], handshake: rcHandshake },
  checkKey: appCheck("RingCentral", RC_CLIENT_ID_ENV, RC_KEY, () => `${rcServer()}/restapi/oauth/token`, true),
  oauth: {
    requiredScopes: rcOAuth().requiredScopes,
    authorizeUrl: (p) => rcOAuth().authorizeUrl(p),
    exchange: (p, signal) => rcOAuth().exchange(p, signal),
    refresh: (t, signal) => rcOAuth().refresh(t, signal),
    revoke: (t, signal) => rcOAuth().revoke(t, signal),
  },
});

/**
 * Each person's own mailbox, for sending one-to-one outreach from their own address and reading the replies (mailbox.ts).
 * Gmail and Outlook sign in through the calendar's own Google and Microsoft apps (same client id env var, client secret
 * in the vault under the calendar's key), so the super admin sets up one app per company, not two. IMAP/SMTP mailboxes
 * sign in with an app password the person types in. Flags: GMAIL_ADAPTER / OUTLOOK_MAIL_ADAPTER / IMAP_SMTP_ADAPTER = live.
 * maxAttempts 1: a send the provider may already have accepted is never repeated (a duplicate email to a prospect is
 * worse than a failed one the rep can retry), and replies are read again on the next scheduled run anyway.
 */
const MAILBOX_LIMITS: Limits = { perMinute: 300, timeoutMs: 15_000, maxAttempts: 1, breakerAfter: 8, coolDownMs: 60_000, budgetMs: 20_000 };
registerAdapter({
  key: GMAIL_KEY, displayName: "Gmail", version: "1.0.0", flag: "GMAIL_ADAPTER", ownership: "user",
  ports: { mailbox: (d) => gmail({ http: d.http }) },
  limits: MAILBOX_LIMITS, creditCents: 0,
  oauth: googleOAuth({ clientIdEnv: GOOGLE_CLIENT_ID_ENV, client: () => oauthClient(GOOGLE_CALENDAR_KEY, GOOGLE_CLIENT_ID_ENV), http: liveHttp, scopes: gmailScopes, required: gmailRequired }),
});
registerAdapter({
  key: OUTLOOK_KEY, displayName: "Outlook", version: "1.0.0", flag: "OUTLOOK_MAIL_ADAPTER", ownership: "user",
  ports: { mailbox: (d) => outlookMail({ http: d.http }) },
  limits: MAILBOX_LIMITS, creditCents: 0,
  oauth: microsoftOAuth({ clientIdEnv: MICROSOFT_CLIENT_ID_ENV, client: () => oauthClient(MICROSOFT_CALENDAR_KEY, MICROSOFT_CLIENT_ID_ENV), http: liveHttp,
    scopes: () => OUTLOOK_SCOPES, required: () => OUTLOOK_REQUIRED }),
});
/**
 * The business's own company email account (company-mail.ts): connected once by the owner and their IT admin, then each
 * person's CRM email goes out from their own address. Google Workspace uses the Gmail adapter with a per-person token
 * minted by the platform's service account (domain-wide delegation, gmail.send only, so replies aren't read); Microsoft
 * 365 uses the Outlook adapter on /users/{address} with an app-only token (Mail.Send + Mail.Read, replies read).
 * Tokens come from company-mail.ts (InvokeOpts.token), never from a stored connection.
 * Flags: GOOGLE_WORKSPACE_MAIL_ADAPTER / MICROSOFT_365_MAIL_ADAPTER = live.
 */
registerAdapter({
  key: GOOGLE_WORKSPACE_MAIL_KEY, displayName: "Google Workspace", version: "1.0.0", flag: "GOOGLE_WORKSPACE_MAIL_ADAPTER", ownership: "tenant",
  ports: { mailbox: (d) => gmail({ http: d.http }) }, unsupported: ["listReplies"],
  limits: MAILBOX_LIMITS, creditCents: 0,
});
registerAdapter({
  key: MICROSOFT_365_MAIL_KEY, displayName: "Microsoft 365", version: "1.0.0", flag: "MICROSOFT_365_MAIL_ADAPTER", ownership: "tenant",
  ports: { mailbox: (d) => outlookMail({ http: d.http, appOnly: true }) },
  limits: MAILBOX_LIMITS, creditCents: 0,
});
// SMTP and IMAP are slower to open than an HTTPS call (TCP + TLS + sign-in), so they get a longer deadline. Per-provider sending
// caps (Yahoo, iCloud, Zoho each limit daily sends) are well above the daily limit an owner can set per mailbox.
registerAdapter({
  key: IMAP_SMTP_KEY, displayName: "Email (IMAP/SMTP)", version: "1.0.0", flag: "IMAP_SMTP_ADAPTER", ownership: "user",
  ports: { mailbox: () => imapSmtp() },
  limits: { ...MAILBOX_LIMITS, perMinute: 120, timeoutMs: 25_000, budgetMs: 30_000 }, creditCents: 0,
});

/*
 * Credential sources for the Hiring pack (H4): free government data. Off until each flag is "live". The registry and the
 * OIG file need no key; SAM.gov needs a free api.data.gov key on the console. Limits are well inside each source's own:
 * the OIG adapter downloads a ~15 MB file at most once a day, so it gets a longer timeout and fewer attempts.
 */
registerAdapter({
  key: "NPIRegistry", displayName: "NPI Registry", version: "1.0.0", flag: "NPI_REGISTRY_ADAPTER", ownership: "platform",
  ports: { credentials: (d) => nppesAdapter({ http: d.http }) }, unsupported: ["checkExclusion"],
  limits: { perMinute: 60, timeoutMs: 10_000, maxAttempts: 3, breakerAfter: 5, coolDownMs: 60_000, budgetMs: 20_000 }, creditCents: 0,
});
registerAdapter({
  key: "OIGExclusions", displayName: "OIG exclusion list", version: "1.0.0", flag: "OIG_EXCLUSIONS_ADAPTER", ownership: "platform",
  ports: { credentials: (d) => leieAdapter({ http: d.http }) }, unsupported: ["lookupProvider"],
  limits: { perMinute: 30, timeoutMs: 45_000, maxAttempts: 2, breakerAfter: 3, coolDownMs: 300_000, budgetMs: 90_000 }, creditCents: 0,
});
registerAdapter({
  key: "SAMExclusions", displayName: "SAM.gov exclusions", version: "1.0.0", flag: "SAM_EXCLUSIONS_ADAPTER", ownership: "platform",
  ports: { credentials: (d) => samAdapter({ apiKey: d.apiKey, http: d.http }) }, unsupported: ["lookupProvider"],
  limits: { perMinute: 30, timeoutMs: 10_000, maxAttempts: 3, breakerAfter: 5, coolDownMs: 60_000, budgetMs: 20_000 }, creditCents: 0,
  checkKey: (secret, signal, h) => checkSamKey(secret, signal, h),
});
/**
 * Public discussion for research (2026-12-10): what real people say about a subject, before simulated people are written.
 * Only platforms whose official access allows it; research fans out to every one that is switched on and may serve the
 * business (integrations/discussions.ts). Platform names stay on the console; businesses see "forums", "video comments"...
 * Flags: <PLATFORM>_ADAPTER = live. Keys on the console: YouTube API key; Bluesky "handle:app-password"; Reddit
 * "client-id:secret" (only after Reddit's commercial Data API agreement; REDDIT_TENANTS lists who it serves until the
 * agreement covers every business); X bearer token of a paid plan. Hacker News needs no key.
 */
const DISCUSSION_LIMITS: Limits = { perMinute: 30, timeoutMs: 10_000, maxAttempts: 2, breakerAfter: 5, coolDownMs: 60_000, budgetMs: 20_000 };
const discussionCheck = (make: (d: { apiKey: () => Promise<string>; http?: Http }) => { sync(o: { signal: AbortSignal }): Promise<{ balanceLabel: string }> }) =>
  async (secret: string, signal: AbortSignal, h?: Http) => (await make({ apiKey: async () => secret, http: h }).sync({ signal })).balanceLabel;
registerAdapter({
  key: "hackernews", displayName: "Hacker News", version: "1.0.0", flag: "HACKERNEWS_ADAPTER", ownership: "platform",
  ports: { discussions: (d) => hackerNewsAdapter(d) }, limits: DISCUSSION_LIMITS, creditCents: 0,
  checkKey: async () => "No key needed",
});
registerAdapter({
  key: "youtube", displayName: "YouTube", version: "1.0.0", flag: "YOUTUBE_ADAPTER", ownership: "platform",
  ports: { discussions: (d) => youTubeAdapter(d) }, limits: DISCUSSION_LIMITS, creditCents: 0, checkKey: discussionCheck(youTubeAdapter),
});
registerAdapter({
  key: "bluesky", displayName: "Bluesky", version: "1.0.0", flag: "BLUESKY_ADAPTER", ownership: "platform",
  ports: { discussions: (d) => blueskyAdapter(d) }, limits: DISCUSSION_LIMITS, creditCents: 0, checkKey: discussionCheck(blueskyAdapter),
});
registerAdapter({
  key: "reddit", displayName: "Reddit", version: "1.0.0", flag: "REDDIT_ADAPTER", ownership: "platform", tenantsEnv: "REDDIT_TENANTS",
  ports: { discussions: (d) => redditAdapter(d) }, limits: DISCUSSION_LIMITS, creditCents: Number(process.env.REDDIT_CALL_CENTS ?? 0), checkKey: discussionCheck(redditAdapter),
});
registerAdapter({
  key: "x_api", displayName: "X", version: "1.0.0", flag: "X_ADAPTER", ownership: "platform",
  ports: { discussions: (d) => xAdapter(d) }, limits: DISCUSSION_LIMITS, creditCents: Number(process.env.X_POST_CENTS ?? 0), checkKey: discussionCheck(xAdapter),
});
