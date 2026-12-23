/**
 * Deletion on request (Integration Rulebook 2), for the privacy module. Runs in the privacy module's platform
 * transaction and matches people by their privacy fingerprints (platform/privacy/subject.ts), never by name. Kept apart
 * from ./index.ts so it loads on its own; it registers with privacy (platform/privacy/erasers.ts), so privacy never
 * imports agents (finding F-100).
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";
import { registerEraser } from "@/platform/privacy";

/** Forgets the person's consent records and clears them from every agent task's target and input, in every business. */
export async function eraseAgentSubjects(q: Queryable, hashes: string[]): Promise<{ tenantId: string; tasks: number; consents: number }[]> {
  if (!hashes.length) return [];
  return (await q.query<{ o_tenant: string; o_tasks: number; o_consents: number }>("select * from agents.erase_subjects($1::text[])", [hashes])).rows
    .map((r) => ({ tenantId: r.o_tenant, tasks: r.o_tasks, consents: r.o_consents }));
}

// Tasks and consents aren't people or leads, so only the business is reported (it shows in the deletion's audit).
registerEraser("agents", { erase: async (q, hashes) => (await eraseAgentSubjects(q, hashes)).map((r) => ({ tenantId: r.tenantId })) });
