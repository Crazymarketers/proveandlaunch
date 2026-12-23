/**
 * Route `/api/voice/network-config` (GET): the voice network's config snapshot for the SIP edge's config agent
 * (services/voice/agent). Not a page and no session: each edge server proves itself with its own token,
 * `Authorization: Bearer <token>`. VOICE_CONFIG_TOKENS lists the edges as `name:sha256(token)` pairs, so the app never
 * holds the tokens themselves and one server can be cut off by removing its line (security review S-412). Every pull
 * is logged with the edge's name. Off (404) until VOICE_CONFIG_TOKENS and VOICE_CONFIG_KEY are both set. Trunk
 * passwords inside are encrypted with VOICE_CONFIG_KEY. Sends 304 when the edge already has this snapshot.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { buildNetworkConfig, edgeKey } from "@/products/voice/voice/netconfig";
import { withPlatform, SYSTEM_USER_ID } from "@/shared/db/tenant";

const NO_STORE = { "cache-control": "no-store", "x-content-type-options": "nosniff" };

/** The edges allowed to pull: name → sha256 of its token (hex). Malformed lines are ignored, never half-trusted. */
function edges(): { name: string; hash: Buffer }[] {
  return (process.env.VOICE_CONFIG_TOKENS ?? "").split(",").map((s) => s.trim().split(":"))
    .filter((p) => p.length === 2 && /^[a-z0-9-]{1,40}$/.test(p[0]) && /^[0-9a-f]{64}$/.test(p[1]))
    .map(([name, hex]) => ({ name, hash: Buffer.from(hex, "hex") }));
}

/** The name of the edge whose token this is, or null. Compares hashes in constant time against every edge. */
function whichEdge(req: Request, list: { name: string; hash: Buffer }[]): string | null {
  const got = (req.headers.get("authorization") ?? "").replace(/^Bearer /, "");
  // Tokens are 32+ characters (README); a shorter one is never valid, whatever the list says.
  if (got.length < 32) return null;
  const h = createHash("sha256").update(got).digest();
  let found: string | null = null;
  for (const e of list) if (timingSafeEqual(h, e.hash)) found = e.name;
  return found;
}

/** An edge's config agent pulls the current snapshot (every minute, and at start-up). */
export async function GET(req: Request) {
  const list = edges();
  const key = edgeKey();
  if (list.length === 0 || !key) return new Response("Not found", { status: 404, headers: NO_STORE });
  const edge = whichEdge(req, list);
  if (!edge) {
    console.warn(JSON.stringify({ level: "warn", msg: "voice network config refused", reason: "token" }));
    return new Response("Not allowed", { status: 401, headers: NO_STORE });
  }
  try {
    const cfg = await withPlatform({ userId: SYSTEM_USER_ID }, (q) => buildNetworkConfig(q, key));
    const etag = `"${cfg.hash}"`;
    const fresh = req.headers.get("if-none-match") !== etag;
    console.info(JSON.stringify({ level: "info", msg: "voice network config pulled", edge, hash: cfg.hash.slice(0, 12), changed: fresh }));
    if (!fresh) return new Response(null, { status: 304, headers: { ...NO_STORE, etag } });
    return Response.json(cfg, { headers: { ...NO_STORE, etag } });
  } catch (e) {
    console.error(JSON.stringify({ level: "error", msg: "voice network config failed", edge, error: (e as Error).message.slice(0, 200) }));
    return Response.json({ error: "Try again" }, { status: 500, headers: NO_STORE });
  }
}
