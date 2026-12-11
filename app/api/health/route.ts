import { checkHealth } from "@/shared/observability/health";

/**
 * Public health check for uptime monitors (.github/workflows/uptime.yml, or an external service).
 * 200 when the Worker can reach the database, 503 when it can't. No internals in the answer.
 */
export const dynamic = "force-dynamic";

const HEADERS = { "cache-control": "no-store", "content-type": "application/json" };

/** Health check: 200 when the database answers, 503 when it doesn't. Says nothing else. */
export async function GET(): Promise<Response> {
  const h = await checkHealth();
  return new Response(JSON.stringify({ status: h.ok ? "ok" : "down", database: h.database, time: new Date().toISOString() }),
    { status: h.ok ? 200 : 503, headers: HEADERS });
}

/** Same check for monitors that only send HEAD. */
export async function HEAD(): Promise<Response> {
  const h = await checkHealth();
  return new Response(null, { status: h.ok ? 200 : 503, headers: HEADERS });
}
