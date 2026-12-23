/**
 * Page `/sales/autopilot`. Permission checked on the server: `sales.workspace` (via salesPage; others see the restricted
 * state from the sales layout). The owner sees the whole team's queue and sets the company rules; a salesperson sees
 * their own drafts and picks their own autonomy under the owner's ceiling.
 */

import type { Metadata } from "next";
import * as AP from "@/platform/ai/autopilot";
import { shell } from "@/platform/business/overview";
import { withTenant } from "@/shared/db/tenant";
import { ago } from "@/shared/format";
import { data, salesPage } from "../page-guard";
import { AutopilotView } from "./AutopilotView";

export const metadata: Metadata = { title: "Autopilot" };

/** Design: Autopilot (3.3). Approval queue, autonomy matrix, guardrails, live activity and capacity. */
export default async function Autopilot({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const actor = (await salesPage())!;
  const { tab } = await searchParams;
  const [s, queue, act, cap, running, sh] = await Promise.all([
    AP.settings(actor), AP.queue(actor), AP.activity(actor), AP.capacity(actor), AP.runsRunning(actor),
    withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as "sales" }, (q) => shell(q, actor.tenantId!, actor.userId)),
  ]);
  const set = data(s);
  const a = data(act);
  return (
    <AutopilotView
      tab={tab ?? "queue"}
      business={sh.business} me={sh.me} readOnly={sh.readOnly}
      settings={set}
      actions={AP.ACTIONS.map((x) => ({ key: x.key, label: x.label, desc: x.desc, opts: x.opts, sends: x.sends }))}
      limits={AP.LIMITS.map((l) => ({ key: l.key, label: l.label, unit: l.unit, min: l.min, max: l.max }))}
      rules={AP.RULES.map((r) => ({ key: r.key, label: r.label, desc: r.desc, locked: r.locked }))}
      autoOff={AP.AUTO_OFF}
      queue={data(queue).map((q) => ({ id: q.id, type: q.type, title: q.title, meta: [q.meta, set.canManage && q.owner ? `For ${q.owner}` : "", ago(q.createdAt)].filter(Boolean).join(" · "),
        subject: q.subject, body: q.body, why: q.why, okLabel: q.okLabel, filter: q.filter, editable: q.editable, sms: q.kind === "sms", leadId: q.leadId }))}
      feed={a.feed.map((f) => ({ ...f, w: ago(f.at) }))}
      today={a.today}
      capacity={data(cap)}
      running={data(running)}
      baseline={AP.MANUAL_BASELINE}
    />
  );
}
