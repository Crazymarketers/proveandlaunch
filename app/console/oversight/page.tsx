/**
 * Page `/console/oversight`. Permission checked on the server: `business.manage_all`.
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { accessRequests, liveSession } from "@/platform/admin/console";
import { num, shortDate, when } from "@/shared/format";
import { OversightView, type OversightProps } from "./OversightView";

export const metadata: Metadata = { title: "Customer data oversight" };

/** Design: flow-sa-15-platoversight. Business data opens only inside an approved, 60-minute, read-only session. */
export default async function Oversight() {
  const actor = await requireActor("business.manage_all");
  const props = await withPlatform({ userId: actor.userId }, async (q): Promise<OversightProps> => {
    const reqs = await accessRequests(q);
    const s = await liveSession(q);
    return {
      live: s ? {
        id: s.id, business: s.business, reason: s.reason, endsAt: s.endsAt.toISOString(),
        tabs: {
          leads: { heads: ["Lead", "Stage", "Last step", "Status"], rows: [] },
          jobs: { heads: ["When", "Job", "Result", "Tries"], rows: s.jobs.map((j) => [when(j.at), j.id, j.status === "failed" ? j.error : "Worked on retry", String(j.attempts)]) },
          use: { heads: ["Day", "Action", "Credits"], rows: s.usage.map((u) => [shortDate(u.day), u.op, num(u.credits)]) },
          qual: { heads: ["Check", "Result", "Records", "Fix"], rows: [] },
        },
      } : null,
      ready: reqs.filter((r) => r.status === "Approved").map((r) => ({ id: r.id, business: r.business, line: `${r.reason} · approved by ${r.owner}` })),
      past: reqs.filter((r) => r.status === "Ended" || r.status === "Cancelled").slice(0, 10).map((r) => ({ id: r.id, business: r.business, line: `${r.reason} · ${r.by}`, status: r.status })),
    };
  });
  return <OversightView {...props} />;
}
