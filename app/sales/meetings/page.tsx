/**
 * Page `/sales/meetings`. Permission checked on the server: `sales.workspace` (via salesPage). A salesperson sees their
 * own meetings (row-level security); the owner sees the team's.
 */

import type { Metadata } from "next";
import * as S from "@/products/launch/sales";
import * as AP from "@/platform/ai/autopilot";
import { shell } from "@/platform/business/overview";
import { withTenant } from "@/shared/db/tenant";
import { data, salesPage, seesTeam } from "../page-guard";
import { meetingSel } from "./detail";
import { MeetingsView } from "./MeetingsView";

export const metadata: Metadata = { title: "Meetings" };
const TABS = ["upcoming", "needs", "routing", "outcomes"] as const;

/** Design: Meetings (3.12). The week's numbers, the list by tab and the prep for the selected meeting. */
export default async function Meetings({ searchParams }: { searchParams: Promise<{ tab?: string; m?: string }> }) {
  const actor = (await salesPage())!;
  const sp = await searchParams;
  const tab = (TABS as readonly string[]).includes(sp.tab ?? "") ? (sp.tab as (typeof TABS)[number]) : "upcoming";
  const [res, cal, ap, running, sh] = await Promise.all([S.meetingBoard(actor), S.myCalendar(actor).catch(() => null), AP.settings(actor), AP.runsRunning(actor),
    withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as "sales" }, (q) => shell(q, actor.tenantId!, actor.userId))]);
  const b = data(res);
  const list = tab === "needs" ? b.needs : tab === "outcomes" ? b.outcomes : tab === "upcoming" ? b.upcoming : [];
  const all = [...b.upcoming, ...b.needs, ...b.outcomes];
  const pick = all.find((m) => m.id === sp.m) ?? list[0] ?? null;
  const sel = pick ? await meetingSel(actor, pick) : null;
  const c = cal?.ok ? (cal.data as { state: string; label?: string }) : null;
  const s = data(ap);
  return (
    <MeetingsView
      tab={tab} isOwner={seesTeam(actor)} me={sh.me} business={sh.business} readOnly={sh.readOnly}
      stats={b.stats} counts={{ upcoming: b.upcoming.length, needs: b.needs.length, outcomes: b.outcomes.length }}
      calendar={c ? (c.state === "connected" ? `Connected${c.label ? ` · ${c.label}` : ""}` : c.state === "demo" ? "Demo calendar" : c.state === "needs_reconnect" ? "Needs reconnecting" : "Not connected") : "Not connected"}
      list={list.map((m) => ({ id: m.id, lead: m.lead, company: m.company, when: m.when, owner: m.owner, title: m.title, tag: m.outcome ? S.MEETING_OUTCOME_LABEL[m.outcome] : m.needs ?? S.RESPONSE_LABEL[m.response],
        tagCls: m.outcome === "no_show" ? "tag alert" : m.outcome ? "tag ok" : m.needs ? "tag lime" : m.response === "accepted" ? "tag ok" : "tag", on: m.id === pick?.id }))}
      sel={sel}
      afu={{ presets: s.presets, maxTouches: s.maxTouches, canManage: s.canManage, running: data(running) }}
    />
  );
}
