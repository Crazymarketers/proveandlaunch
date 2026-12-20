/**
 * Liveness for uptime monitors: is the Worker running and can it reach Postgres (through Hyperdrive)?
 * Never returns error text, hosts or versions, because the endpoint is public.
 */
import { withAnonymous } from "@/shared/db/tenant";

/** The public health answer: up or down and whether the database answers, nothing more. */
export type Health = { ok: boolean; database: "ok" | "down" };

type Probe = () => Promise<unknown>;
const realProbe: Probe = () => withAnonymous((q) => q.query("select 1"));
let probe: Probe = realProbe;
/** Tests swap the database probe; null restores the real one. */
export function setHealthProbe(fn: Probe | null) { probe = fn ?? realProbe; }

/**
 * Asks the database for `select 1` within a time limit, so a hung database reads as down instead of hanging the
 * check.
 */
export async function checkHealth(opts: { timeoutMs?: number } = {}): Promise<Health> {
  const timeoutMs = opts.timeoutMs ?? 3000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      probe(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("health check timed out")), timeoutMs); }),
    ]);
    return { ok: true, database: "ok" };
  } catch (e) {
    console.error(JSON.stringify({ level: "error", msg: "health check failed", error: (e as Error).message.slice(0, 200) }));
    return { ok: false, database: "down" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
