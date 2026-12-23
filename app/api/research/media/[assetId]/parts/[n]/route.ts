/**
 * One part of a research file upload (PUT, raw bytes, up to 8 MB). Server actions take 2 MB at most, so parts come
 * here. Signed in with research.workspace (owners, marketing leads, marketing members), from our own pages only
 * (Origin), with the part's sha256 in `x-content-sha256`. The research module checks the part's size, hash, owner
 * business and, for part 0, that its first bytes match what was checked when the upload started.
 */
import { ForbiddenError, UnauthenticatedError } from "@/platform/identity/errors";
import { authorize } from "@/shared/security/guard";
import { readCappedBytes, sameOrigin } from "@/shared/security/body";
import { requestMeta, sessionToken } from "@/shared/security/request-context";
import * as Research from "@/products/prove/research";
import { PART_BYTES } from "@/products/prove/research/media/formats";

const NO_STORE = { "cache-control": "private, no-store", "x-content-type-options": "nosniff" };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: NO_STORE });

/**
 * Receives one part of a research file upload; the research module checks its size, hash and owner before storing it
 * encrypted.
 */
export async function PUT(req: Request, { params }: { params: Promise<{ assetId: string; n: string }> }) {
  if (!sameOrigin(req)) return json({ ok: false, error: "Upload from the research screen." }, 403);
  const meta = await requestMeta();
  let actor;
  try { actor = await authorize(await sessionToken(), "research.workspace", meta); }
  catch (e) {
    if (e instanceof UnauthenticatedError) return json({ ok: false, error: "Sign in again, then upload the file." }, 401);
    if (e instanceof ForbiddenError) return json({ ok: false, error: "You don’t have access to research." }, 403);
    throw e;
  }
  const { assetId, n } = await params;
  if (!/^\d{1,2}$/.test(n)) return json({ ok: false, error: "That part doesn’t belong to this file." }, 400);
  const bytes = await readCappedBytes(req, PART_BYTES);
  if (bytes === null) return json({ ok: false, error: "That part is too large. Start the upload again." }, 413);
  const r = await Research.putMediaPart(actor, meta, { assetId, n: Number(n), bytes, sha256: req.headers.get("x-content-sha256") ?? "" });
  return json(r, r.ok ? 200 : 400);
}
