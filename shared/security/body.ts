/**
 * Reads a request body as text, refusing it once it passes `max` bytes. Checks the declared length first, then counts
 * while reading, so an oversized or endless body is never held in memory in full (ASVS 12.1.1, 13.1.x). Returns null
 * when too large.
 */
export async function readCapped(req: Request, max: number): Promise<string | null> {
  const b = await readCappedBytes(req, max);
  return b === null ? null : new TextDecoder().decode(b);
}

/** readCapped, as bytes: for uploads. Returns null when too large. */
export async function readCappedBytes(req: Request, max: number): Promise<Uint8Array | null> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > max) return null;
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { await reader.cancel().catch(() => {}); return null; }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { all.set(c, at); at += c.byteLength; }
  return all;
}

/**
 * Whether a state-changing request came from our own pages: the browser's Origin header must name this host. Session
 * cookies are SameSite=Lax already; this is the second lock for routes that take uploads outside server actions
 * (ASVS 50.x CSRF). A request with no Origin is refused.
 */
export function sameOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return false;
  try {
    const o = new URL(origin), host = req.headers.get("host") ?? new URL(req.url).host;
    return o.host === host && (o.protocol === "https:" || o.hostname === "localhost" || o.hostname === "127.0.0.1");
  } catch { return false; }
}
