/**
 * The AI simulation disclaimer, per person: everyone who can run research (research.workspace) accepts the current version
 * before their first experiment in a business, and again whenever the version changes. The research module calls
 * assertCurrentConsent inside its own transaction, so the rule holds on the server whatever the screens show.
 */
import "server-only";
import { z } from "zod";
import { assertCan, type Actor, type Role } from "@/platform/identity";
import { withTenant } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { audit } from "@/shared/security/audit";
import { DISCLAIMER } from "./text";
import { fingerprint } from "./fingerprint";

export { DISCLAIMER, disclaimerText } from "./text";
/** What every disclaimer action returns. */
export type Result<T = undefined> = { ok: true; message: string; data: T } | { ok: false; error: string; field?: string };
/** The caller's IP and user agent, for the audit log. */
export type Meta = { ip: string; userAgent: string };
/** Whether this person must accept the research disclaimer, the current version and what they accepted. */
export type ConsentStatus = { required: boolean; version: number; acceptedVersion: number | null; acceptedAt: Date | null };

/** Thrown by assertCurrentConsent. Callers turn it into a refusal the screen can act on (send the person to accept). */
export class ConsentRequired extends Error {
  constructor() { super("Before you run research, read the AI simulation disclaimer and accept it."); }
}

type Current = { version: number; fingerprint: string };
let override: Current | null = null;
const current = (): Current => override ?? { version: DISCLAIMER.version, fingerprint: fingerprint() };
/** Tests only: pretend a different version is current (null puts the real one back). */
export function setDisclaimerForTests(c: Current | null) { override = c; }

const AcceptSchema = z.object({ version: z.number().int().positive(), understood: z.literal(true) }).strict();

async function latest(q: Queryable, tenantId: string, userId: string) {
  const r = await q.query<{ version: number; accepted_at: Date }>(
    "select version, accepted_at from disclaimer.acceptances where tenant_id = $1 and user_id = $2 order by version desc limit 1", [tenantId, userId]);
  return r.rows[0] ?? null;
}
async function hasAccepted(q: Queryable, tenantId: string, userId: string, version: number) {
  const r = await q.query("select 1 from disclaimer.acceptances where tenant_id = $1 and user_id = $2 and version = $3", [tenantId, userId, version]);
  return (r.rowCount ?? 0) > 0;
}

async function asResearcher<T>(actor: Actor, fn: (q: Queryable, tenantId: string) => Promise<T>): Promise<T> {
  assertCan(actor, "research.workspace", { tenantId: actor.tenantId });
  const tenantId = actor.tenantId!;
  return withTenant({ tenantId, userId: actor.userId, role: actor.role as Exclude<Role, "super_admin"> }, (q) => fn(q, tenantId));
}

/** Whether the signed-in person still has to accept the current version. */
export function consentStatus(actor: Actor): Promise<Result<ConsentStatus>> {
  return asResearcher(actor, async (q, tenantId) => {
    const c = current();
    const last = await latest(q, tenantId, actor.userId);
    const required = !(await hasAccepted(q, tenantId, actor.userId, c.version));
    return { ok: true, message: "Done", data: { required, version: c.version, acceptedVersion: last?.version ?? null, acceptedAt: last?.accepted_at ?? null } };
  });
}

/** Records the person's acceptance of the version they were shown. Accepting again is harmless. */
export function acceptDisclaimer(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asResearcher(actor, async (q, tenantId): Promise<Result> => {
    const p = AcceptSchema.safeParse(input);
    if (!p.success) {
      const versionBad = p.error.issues.some((i) => i.path[0] === "version");
      return versionBad
        ? { ok: false, error: "The disclaimer has changed. Reload the page to read the new version.", field: "version" }
        : { ok: false, error: `Tick “${DISCLAIMER.checkbox}” to continue.`, field: "understood" };
    }
    const c = current();
    if (p.data.version !== c.version) return { ok: false, error: "The disclaimer has changed. Reload the page to read the new version.", field: "version" };
    const r = await q.query(
      `insert into disclaimer.acceptances(tenant_id, user_id, version, text_sha256, ip, user_agent) values ($1, $2, $3, $4, $5, $6)
       on conflict (tenant_id, user_id, version) do nothing returning id`,
      [tenantId, actor.userId, c.version, c.fingerprint, meta.ip.slice(0, 100), meta.userAgent.slice(0, 400)]);
    if (r.rowCount) await audit(q, { action: "disclaimer.accepted", targetType: "disclaimer", targetId: String(c.version), ip: meta.ip, userAgent: meta.userAgent,
      metadata: { version: c.version, fingerprint: c.fingerprint } });
    return { ok: true, message: "Thanks. You can run research now.", data: undefined };
  });
}

/** For other modules, inside their own business transaction: throws ConsentRequired unless this person accepted the current version. */
export async function assertCurrentConsent(q: Queryable, tenantId: string, userId: string): Promise<void> {
  if (!(await hasAccepted(q, tenantId, userId, current().version))) throw new ConsentRequired();
}
