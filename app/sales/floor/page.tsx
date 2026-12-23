/**
 * Page `/sales/floor`. Permission checked on the server: `sales.workspace` (via salesPage; others see the restricted
 * state from the sales layout). A salesperson works their own leads; the owner sees the whole team's and can assign.
 */

import type { Metadata } from "next";
import * as S from "@/products/launch/sales";
import * as AI from "@/platform/ai";
import * as AP from "@/platform/ai/autopilot";
import { shell } from "@/platform/business/overview";
import { withTenant } from "@/shared/db/tenant";
import { ago } from "@/shared/format";
import { data, salesPage } from "../page-guard";
import { FloorView, type FloorSel } from "./FloorView";

export const metadata: Metadata = { title: "Sales Floor" };

const isDemo = (company: string) => company.endsWith("(demo)");

/** Design: Sales Floor and dialer (3.5). Queue on the left, the selected person in the middle, the phone and help on the right. */
export default async function Floor({ searchParams }: { searchParams: Promise<{ lead?: string; tab?: string }> }) {
  const actor = (await salesPage())!;
  const sp = await searchParams;
  const [fl, sh, searches, setup, ap, running] = await Promise.all([
    S.floor(actor),
    withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as "sales" }, (q) => shell(q, actor.tenantId!, actor.userId)),
    S.signalSearches(actor).catch(() => null),
    S.getSetup(actor).catch(() => null),
    AP.settings(actor), AP.runsRunning(actor),
  ]);
  const f = data(fl);
  const tab = S.FLOOR_TABS.some(([k]) => k === sp.tab) ? (sp.tab as S.FloorTab) : "ready";
  const inTab = f.leads.filter((l) => l.tabs.includes(tab));
  const pick = f.leads.find((l) => l.id === sp.lead) ?? inTab[0] ?? null;

  let sel: FloorSel = null;
  if (pick) {
    const [d, ai, cp, pb] = await Promise.all([
      S.leadDetail(actor, pick.id), AI.assistantFor(actor, pick.id).catch(() => null), S.callPanel(actor, pick.id).catch(() => null), S.playbookPanel(actor, { leadId: pick.id }).catch(() => null),
    ]);
    const det = data(d);
    if (det) {
      const brief = ai?.ok && ai.data?.brief && ai.data.brief.status !== "rejected" ? (ai.data.brief.content as AI.Brief) : null;
      const sig = det.company?.signals?.[0] ?? null;
      const call = cp?.ok ? cp.data : null;
      sel = {
        id: pick.id, name: pick.name, title: pick.title, company: pick.company, city: pick.city, industry: det.company?.industry ?? "", staff: det.company?.staff ?? 0,
        website: det.company?.website ?? null, phone: pick.phone, email: pick.email, score: pick.score, why: pick.why, stage: S.STAGE_LABEL[pick.stage],
        ownerId: pick.ownerId, ownerName: det.ownerName, smsConsent: pick.smsConsent, optedOut: det.optedOut, demo: isDemo(pick.company),
        signal: sig ? { text: sig.text, when: sig.when } : null, otherSignals: (det.company?.signals ?? []).slice(1, 4).map((s) => s.text),
        canCall: !!call?.canCall, callBlocked: call ? call.blocked : "We couldn’t check the phone right now.", recordCalls: !!call?.recordCalls, consentMessage: call?.consentMessage ?? "",
        brief: brief && { research: brief.research.map((p) => p.text), talking: brief.talkingPoints.map((p) => p.text), questions: brief.questions, next: brief.nextAction.text },
        objections: pb?.ok ? pb.data.flatMap((p) => p.objections).slice(0, 5).map((o) => ({ q: o.objection, a: o.answer })) : [],
        timeline: det.activity.slice(0, 8).map((a) => ({ k: S.KIND_LABEL[a.kind as keyof typeof S.KIND_LABEL] ?? a.kind, t: a.notes || (a.callResult ? S.CALL_RESULT_LABEL[a.callResult] : a.outcome ? S.OUTCOME_LABEL[a.outcome] : "Logged"), s: a.by, w: ago(a.at), reply: !a.userId })),
      };
    }
  }
  const list = (searches?.ok ? searches.data : []) as { paused: boolean; lastRunAt: Date | null }[];
  const active = list.filter((s) => !s.paused);
  const lastRun = active.map((s) => s.lastRunAt).filter((d): d is Date => !!d).sort((a, b) => +b - +a)[0];
  const listening = ((setup?.ok ? setup.data : {}) as Record<string, Record<string, unknown>>).listening ?? {};
  const opens = typeof listening.opens === "string" ? listening.opens : null;
  const closes = typeof listening.closes === "string" ? listening.closes : null;
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const s = data(ap);
  return (
    <FloorView
      tab={tab} me={sh.me} business={sh.business} readOnly={sh.readOnly} isOwner={actor.role === "owner"} myId={actor.userId}
      header={{ shop: opens && closes ? `Sales Shop · ${opens}–${closes}` : "Sales Shop hours not set", searches: active.length, lastSync: lastRun ? ago(lastRun) : "—",
        newToday: f.leads.filter((l) => +l.createdAt >= +today).length + f.signals.filter((x) => +x.foundAt >= +today).length, ready: f.leads.filter((l) => l.tabs.includes("ready")).length }}
      tabs={S.FLOOR_TABS.map(([k, l]) => ({ k, l, c: f.leads.filter((x) => x.tabs.includes(k)).length + (k === "new" ? f.signals.length : 0) }))}
      queue={inTab.map((l) => ({ id: l.id, name: l.name, title: l.title, company: l.company, sig: l.signals[0]?.text ?? l.nextStep ?? "", score: l.score, why: l.why,
        age: ago(l.createdAt), contact: l.email && l.phone ? "✓ email · phone" : l.phone ? "phone only" : l.email ? "email only" : "finding contact…", owner: l.ownerName ?? (l.ownerId === actor.userId ? "You" : ""), on: l.id === pick?.id }))}
      signals={tab === "new" ? f.signals.map((x) => ({ id: x.companyId, company: x.company, why: x.why || `${x.industry} in ${x.city}`, search: x.search, age: ago(x.foundAt) })) : []}
      sel={sel}
      sellers={actor.role === "owner" ? f.sellers : []}
      afu={{ presets: s.presets, maxTouches: s.maxTouches, canManage: s.canManage, running: data(running) }}
    />
  );
}
