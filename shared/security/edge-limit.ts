/**
 * A per-address request cap that runs in worker.ts before Next.js, using Cloudflare's Workers Rate Limiting
 * bindings (wrangler.jsonc "ratelimits"). It stops floods cheaply, before any page renders or query runs.
 *
 * It is a first line only: Cloudflare counts per location and is eventually consistent, so the exact limits
 * stay in the database-backed checks (sign-in lockout, sign-up, reset, setup, opt-out, AI). Without the
 * bindings (local dev, tests) it lets everything through, and if a binding fails it lets the request through
 * rather than taking the site down.
 */
import { clientIp } from "@/shared/security/client-ip";

/** Cloudflare's rate limiting binding, as this file uses it. */
export type RateLimiter = { limit(opts: { key: string }): Promise<{ success: boolean }> };
/** The Cloudflare rate limiters bound to the Worker: one for sign-in forms, one for everything else. */
export type LimitEnv = { RL_GENERAL?: RateLimiter; RL_AUTH?: RateLimiter };

/** Unauthenticated forms that cost us an Argon2 hash, an email or a database write. */
const AUTH = /^\/(sign-in|sign-up|staff-sign-in|setup|opt-out|invite\/[^/]+|reset(\/[^/]+)?)\/?$/;
/** Stripe and our own scheduler call these; they have their own signatures/secrets and Stripe sends bursts. */
const EXEMPT = /^\/(api\/stripe\/webhook|api\/jobs\/run|_next\/static\/|favicon)/;

/**
 * Which limiters a request counts against. Sign-in forms count against both, because each attempt costs a password
 * hash or an email.
 */
export function classify(method: string, pathname: string): ("RL_AUTH" | "RL_GENERAL")[] {
  if (EXEMPT.test(pathname)) return [];
  if (method === "POST" && AUTH.test(pathname)) return ["RL_AUTH", "RL_GENERAL"];
  return ["RL_GENERAL"];
}

/**
 * Checks the request against the edge rate limits before the app runs. Returns a 429 response when over the limit,
 * or null to carry on.
 */
export async function edgeLimit(req: Request, env: LimitEnv): Promise<Response | null> {
  const url = new URL(req.url);
  const ip = clientIp(req.headers);
  if (ip === "unknown") return null; // internal calls (the cron) have no client address
  for (const name of classify(req.method, url.pathname)) {
    const rl = env[name];
    if (!rl) continue;
    let ok = true;
    try {
      ok = (await rl.limit({ key: `${name}:${ip}` })).success;
    } catch {
      ok = true; // fail open: the database-backed limits still apply
    }
    if (!ok) {
      console.warn(JSON.stringify({ level: "warn", msg: "rate limited at the edge", limiter: name, path: url.pathname.slice(0, 100) }));
      return new Response("Too many requests. Wait a minute, then try again.", {
        status: 429, headers: { "retry-after": "60", "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
      });
    }
  }
  return null;
}
