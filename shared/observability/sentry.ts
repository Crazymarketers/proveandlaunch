/**
 * Server error reporting to Sentry, without the Sentry SDK.
 *
 * The app runs on Cloudflare Workers through OpenNext, where the Node-oriented SDK is heavy and has known
 * start-up problems, so this sends Sentry's documented envelope format with plain fetch. It is off until the
 * SENTRY_DSN secret is set. It never blocks or breaks a response: one short timeout, every failure swallowed.
 *
 * What leaves our walls: the error type, message and stack, the HTTP method, the route with tokens and ids
 * blanked, the error reference shown to the user (digest), the environment and the release. Never cookies,
 * headers, query strings, request bodies, email addresses, IP addresses or keys.
 */
export type ErrorContext = {
  kind: "request" | "worker" | "scheduled";
  method?: string;
  path?: string;
  routePath?: string;
  routeType?: string;
  digest?: string;
};

type Dsn = { endpoint: string; publicKey: string; raw: string };
type Http = (url: string, init: RequestInit) => Promise<Response>;

const realHttp: Http = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(2000) });
let http: Http = realHttp;
/** Tests swap the HTTP client; null restores the real one. */
export function setSentryHttp(fn: Http | null) { http = fn ?? realHttp; }

/** At most this many events per minute per Worker isolate, so an error loop can't burn the monthly quota. */
const MAX_PER_MINUTE = 20;
let windowStart = 0, sentInWindow = 0;
/** Tests only: clears the per-minute send limit. */
export function resetSentryLimiter() { windowStart = 0; sentInWindow = 0; }

/**
 * Reads a Sentry DSN into its parts, or null when missing or malformed, so a bad setting turns error reporting off
 * instead of crashing.
 */
export function parseDsn(dsn: string | undefined): Dsn | null {
  if (!dsn) return null;
  try {
    const u = new URL(dsn.trim());
    const projectId = u.pathname.replace(/^\/+|\/+$/g, "");
    if (u.protocol !== "https:" || !u.username || !/^\d+$/.test(projectId)) return null;
    if (!/(^|\.)sentry\.io$/.test(u.hostname)) return null; // only Sentry's own hosts, so the DSN can't point data elsewhere
    return { endpoint: `https://${u.host}/api/${projectId}/envelope/`, publicKey: u.username, raw: dsn.trim() };
  } catch {
    return null;
  }
}

/** True when error reporting is configured. */
export function sentryConfigured(): boolean { return parseDsn(process.env.SENTRY_DSN) !== null; }

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const IPV4 = /\b\d{1,3}(\.\d{1,3}){3}\b/g;
const SECRETISH = /\b(sk|pk|rk|whsec|apollo_live|xox[abp])_[A-Za-z0-9_-]{6,}/g;
const BEARER = /\b(bearer|token|key|password|secret)(["'\s:=]+)[^\s"',;]+/gi;
const LONG_TOKEN = /\b[A-Za-z0-9_-]{32,}\b/g;

/** Blanks personal data and secrets in free text (error messages and stack lines). */
export function scrubText(s: string): string {
  return s.replace(EMAIL, "[email]").replace(SECRETISH, "[secret]").replace(BEARER, "$1$2[redacted]").replace(IPV4, "[ip]").replace(LONG_TOKEN, "[token]");
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/** The route without its query string, with invite/reset tokens, ids and long values blanked. */
export function scrubPath(p: string | undefined): string | undefined {
  if (!p) return undefined;
  const path = p.split(/[?#]/)[0];
  return path
    .replace(/^\/(invite|reset)\/[^/]+/, "/$1/[token]")
    .replace(UUID, "[id]")
    .split("/").map((seg) => (seg.length > 40 || /^\d{4,}$/.test(seg) || seg.includes("@") ? "[value]" : seg)).join("/")
    .slice(0, 200);
}

type Frame = { function?: string; filename?: string; lineno?: number; colno?: number; in_app?: boolean };
function frames(stack: string | undefined): Frame[] {
  if (!stack) return [];
  const out: Frame[] = [];
  for (const line of stack.split("\n").slice(1, 40)) {
    const m = line.match(/^\s*at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?$/);
    if (!m) continue;
    const filename = scrubText(m[2]).slice(0, 300);
    out.push({ function: m[1] ? scrubText(m[1]).slice(0, 200) : undefined, filename, lineno: Number(m[3]), colno: Number(m[4]),
      in_app: !/node_modules|node:|\.open-next\/server-functions\/default\/node_modules/.test(filename) });
  }
  return out.reverse(); // Sentry wants the innermost frame last
}

function eventId(): string { return crypto.randomUUID().replace(/-/g, ""); }

/**
 * Builds the error event Sentry receives. Only the error and safe context are sent: no request bodies, cookies or
 * personal data.
 */
export function buildEvent(err: unknown, ctx: ErrorContext) {
  const e = err instanceof Error ? err : new Error(typeof err === "string" ? err : "Non-error thrown");
  const digest = ctx.digest ?? (e as Error & { digest?: string }).digest;
  const path = scrubPath(ctx.path);
  return {
    event_id: eventId(),
    timestamp: Date.now() / 1000,
    platform: "javascript",
    level: "error",
    logger: "proveandlaunch",
    environment: process.env.APP_ENV ?? "development",
    release: process.env.SENTRY_RELEASE || undefined,
    transaction: ctx.routePath ?? path,
    tags: { kind: ctx.kind, ...(ctx.routeType ? { route_type: ctx.routeType } : {}), ...(digest ? { digest: String(digest).slice(0, 64) } : {}) },
    request: path ? { method: ctx.method, url: path } : undefined,
    exception: { values: [{ type: e.name.slice(0, 100), value: scrubText(e.message).slice(0, 1000), stacktrace: { frames: frames(e.stack) } }] },
  };
}

/** Sends one error to Sentry. Resolves to true when Sentry accepted it; never throws. */
export async function captureException(err: unknown, ctx: ErrorContext): Promise<boolean> {
  const dsn = parseDsn(process.env.SENTRY_DSN);
  if (!dsn) return false;
  const now = Date.now();
  if (now - windowStart > 60_000) { windowStart = now; sentInWindow = 0; }
  if (sentInWindow >= MAX_PER_MINUTE) return false;
  sentInWindow++;
  try {
    const event = buildEvent(err, ctx);
    const body = [
      JSON.stringify({ event_id: event.event_id, sent_at: new Date().toISOString(), dsn: dsn.raw }),
      JSON.stringify({ type: "event" }),
      JSON.stringify(event),
    ].join("\n") + "\n";
    const res = await http(dsn.endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-sentry-envelope", "x-sentry-auth": `Sentry sentry_version=7, sentry_key=${dsn.publicKey}, sentry_client=proveandlaunch/1.0` },
      body,
    });
    return res.ok;
  } catch {
    return false; // reporting must never take the app down
  }
}
