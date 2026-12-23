/**
 * A call's recording, decrypted for this request only, for the rep who placed the call or the owner. Every play is
 * audited. Never cached, never indexed, and served as a plain download the page's audio player streams.
 */
import { ForbiddenError, UnauthenticatedError } from "@/platform/identity/errors";
import { authorize } from "@/shared/security/guard";
import { can } from "@/platform/identity/permissions";
import * as S from "@/products/launch/sales";
import { requestMeta, sessionToken } from "@/shared/security/request-context";

const NO_STORE = { "cache-control": "private, no-store", "x-robots-tag": "noindex", "x-content-type-options": "nosniff" };

/** Streams one call recording to the rep who placed the call or the owner; anyone else gets 403. Audited. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const meta = await requestMeta();
  let actor;
  try { actor = await authorize(await sessionToken(), "business.read_own", meta); }
  catch (e) {
    if (e instanceof UnauthenticatedError) return new Response("Sign in first.", { status: 401, headers: NO_STORE });
    if (e instanceof ForbiddenError) return new Response("Not allowed.", { status: 403, headers: NO_STORE });
    throw e;
  }
  if (!can(actor, "sales.workspace", { tenantId: actor.tenantId })) return new Response("Not allowed.", { status: 403, headers: NO_STORE });
  const { id } = await params;
  const r = await S.callRecording(actor, meta, id);
  if (!r.ok || !r.data) return new Response("No recording.", { status: 404, headers: NO_STORE });
  return new Response(new Uint8Array(r.data.bytes), { headers: { ...NO_STORE, "content-type": r.data.contentType, "content-length": String(r.data.bytes.length) } });
}
