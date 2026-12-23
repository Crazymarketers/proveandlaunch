/**
 * Page `/console/health`. Permission checked on the server: `platform.console`.
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { businesses, currentIncident, jobQueues, openFailedJobs, partners } from "@/platform/admin/console";
import { alertChannels } from "@/platform/admin/notify";
import { mailDelivery, MAIL_TEMPLATE_LABEL } from "@/platform/integrations";
import { listProblems } from "@/platform/ops";
import { HealthView, type HealthProps } from "./HealthView";

export const metadata: Metadata = { title: "System health" };

/**
 * Design: flow-sa-19-platmonitoring. Provider figures come from the adapters (mock until go-live). The Problems section
 * is the problem list behind the automatic fixer (platform/ops): errors caught while people use the app, cleaned.
 */
export default async function Health() {
  const actor = await requireActor("platform.console");
  const props = await withPlatform({ userId: actor.userId }, async (q): Promise<HealthProps> => {
    const inc = await currentIncident(q);
    const pts = (await partners(q)).filter((p) => p.keyType === "Platform key");
    const names = new Map((await businesses(q)).map((b) => [b.id, b.name]));
    const queues = await jobQueues(q);
    const jobs = await openFailedJobs(q);
    const err = pts.length ? pts.reduce((a, p) => a + p.health.errorRatePct, 0) / pts.length : 0;
    const failed = jobs.filter((j) => j.status === "failed").length;
    const mail = await mailDelivery(q, 7);
    const open = inc && inc.status !== "resolved";
    const problems = await listProblems(q);
    return {
      incident: inc ? { id: inc.id, open: !!open, title: inc.title, status: inc.status[0].toUpperCase() + inc.status.slice(1), summary: inc.summary, affected: inc.affected.length } : null,
      kpis: [
        ["Jobs done", `${(100 - err).toFixed(1)}%`, "last 24 hours"], ["Error rate", `${err.toFixed(1)}%`, "of all calls"],
        ["Waiting jobs", queues.some((x) => x.paused) ? "Paused" : (queues[0]?.metric ?? "0"), queues[0]?.detail ?? "no delay"], ["Failed jobs", String(failed), failed ? "ready to retry" : "all retried"],
      ],
      uptime: pts.map((p) => {
        const today = p.status === "Errors" ? "b" : p.status === "Slow" ? "w" : p.status === "Paused" ? "w" : "";
        const days = Array.from({ length: 30 }, (_, i) => (i === 29 ? today : ""));
        const pct = (100 - (today === "b" ? 1.4 : today === "w" ? 0.2 : 0)).toFixed(1) + "%";
        return { name: p.name, days, pct, err: `${p.health.errorRatePct}% err` };
      }),
      queues: queues.map((x) => ({ key: x.key, name: x.name, metric: x.metric, detail: x.detail, health: x.health, paused: x.paused })),
      jobs: jobs.map((j) => ({ id: j.id, tenantId: j.tenant_id, business: j.tenant_id ? names.get(j.tenant_id) ?? "A removed business" : "All businesses", provider: j.provider_key, error: j.error, attempts: j.attempts, status: j.status })),
      alertChannels: alertChannels(),
      problems: problems.map((p) => ({ id: p.id, sort: p.sort, status: p.status, area: p.area, message: `${p.errorType}: ${p.message}`, count: p.count, regressions: p.regressions,
        lastSeen: p.lastSeen.toISOString().slice(0, 16).replace("T", " "), fixPr: p.fixPr, fromBrowser: p.source === "browser", fixNote: p.fixNote })),
      repoUrl: "https://github.com/Crazymarketers/proveandlaunch",
      mail: {
        days: mail.days, state: !mail.switchedOn ? "off" : mail.senderSet ? "on" : "no_sender",
        counts: [
          { label: "Sent", value: mail.counts.sent, bad: false }, { label: "Delivered", value: mail.counts.delivered, bad: false },
          { label: "Bounced", value: mail.counts.bounced + mail.counts.suppressed, bad: true }, { label: "Spam complaints", value: mail.counts.complained, bad: true },
        ],
        problems: mail.problems.map((p) => ({
          at: p.at.toISOString().slice(0, 16).replace("T", " "), what: (MAIL_TEMPLATE_LABEL[p.template] ?? "Platform email").replace(/^(A|An) /, ""), event: p.event,
          domain: p.domain ?? "—", business: p.tenantId ? names.get(p.tenantId) ?? "A removed business" : "Platform", tenantId: p.tenantId,
        })),
      },
    };
  });
  return <HealthView {...props} />;
}
