/**
 * The automatic fixer's only door into the app (GET: its queue; POST: the next step of one fix). Protected by its own
 * token, `Authorization: Bearer $WATCH_FEED_TOKEN` (32+ characters, a Worker secret); switched off while it's unset.
 * Returns cleaned fields only and is never cached. See platform/ops/feed.ts for what it can and can't do.
 */
import { timingSafeEqual } from "node:crypto";
import { fixerQueue, Report, reportFix } from "@/platform/ops/feed";
import { readCapped } from "@/shared/security/body";

function allowed(req: Request): boolean {
  const want = process.env.WATCH_FEED_TOKEN ?? "";
  const got = (req.headers.get("authorization") ?? "").replace(/^Bearer /, "");
  const a = Buffer.from(got), b = Buffer.from(want);
  return want.length >= 32 && a.length === b.length && timingSafeEqual(a, b);
}

const NO_STORE = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: NO_STORE });

/** The automatic fixer reads its queue of problems (cleaned fields only). */
export async function GET(req: Request) {
  if (!allowed(req)) return new Response("Not allowed", { status: 401, headers: NO_STORE });
  try {
    return json(await fixerQueue());
  } catch (e) {
    console.error(JSON.stringify({ level: "error", msg: "fixer feed failed", error: (e as Error).message.slice(0, 200) }));
    return json({ error: "Try again" }, 500);
  }
}

/** The automatic fixer reports the next step of one fix (size-capped body). */
export async function POST(req: Request) {
  if (!allowed(req)) return new Response("Not allowed", { status: 401, headers: NO_STORE });
  const text = await readCapped(req, 4096);
  if (text === null) return json({ error: "Too large" }, 413);
  let body: unknown;
  try { body = JSON.parse(text); } catch { return json({ error: "Send JSON" }, 400); }
  const r = Report.safeParse(body);
  if (!r.success) return json({ error: r.error.issues[0]?.message ?? "Check the details" }, 400);
  try {
    const out = await reportFix(r.data);
    return out.ok ? json(out) : json({ error: out.error }, out.code);
  } catch (e) {
    console.error(JSON.stringify({ level: "error", msg: "fixer report failed", error: (e as Error).message.slice(0, 200) }));
    return json({ error: "Try again" }, 500);
  }
}
