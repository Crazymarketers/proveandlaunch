/**
 * Error screens in people's browsers send a short report here (components/ui/ErrorState.tsx), so problems that only
 * show in the browser reach the problem list too. Our own pages only (Origin check), at most 2 KB, 10 a minute per
 * address per Worker isolate (the edge limiter in front catches floods across isolates), cleaned before storing.
 *
 * Anyone can send one, so these problems are marked as browser-reported and the fixer is never allowed to merge a fix
 * for them on its own (platform/ops/feed.ts): a person reviews those.
 */
import { z } from "zod";
import { recordProblem } from "@/platform/ops/problems";
import { readCapped, sameOrigin } from "@/shared/security/body";
import { clientIp } from "@/shared/security/client-ip";

const Body = z.object({
  errorType: z.string().max(100).optional(),
  message: z.string().max(1000),
  area: z.string().max(500).optional(),
  digest: z.string().max(100).optional(),
});

const PER_MINUTE = 10;
const seen = new Map<string, { start: number; n: number }>();
/** Tests reset the per-address limit. */
export function resetReportLimiter() { seen.clear(); }

function allow(ip: string): boolean {
  const now = Date.now();
  if (seen.size > 5000) seen.clear(); // bounded memory
  const s = seen.get(ip);
  if (!s || now - s.start > 60_000) { seen.set(ip, { start: now, n: 1 }); return true; }
  if (s.n >= PER_MINUTE) return false;
  s.n++;
  return true;
}

/**
 * Takes one browser error report from our own pages (size-capped, rate limited, cleaned) and adds it to the problem
 * list.
 */
export async function POST(req: Request) {
  if (!sameOrigin(req)) return new Response(null, { status: 403 });
  if (!allow(clientIp(req.headers))) return new Response(null, { status: 429 });
  const text = await readCapped(req, 2048);
  if (text === null) return new Response(null, { status: 413 });
  let parsed;
  try { parsed = Body.safeParse(JSON.parse(text)); } catch { return new Response(null, { status: 400 }); }
  if (!parsed.success) return new Response(null, { status: 400 });
  const b = parsed.data;
  const error = Object.assign(new Error(b.message), { name: b.errorType ?? "Error", stack: undefined });
  await recordProblem({ source: "browser", area: b.area, error });
  return new Response(null, { status: 204 });
}
