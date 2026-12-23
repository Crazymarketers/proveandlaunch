/**
 * Page `/sales/meetings/[id]`. Permission checked on the server: `sales.workspace` (via salesPage), then the meeting
 * must be the person's own (the owner: anyone's on the team); otherwise "not found".
 */

import type { Metadata } from "next";
import { notFound } from "next/navigation";
import * as S from "@/products/launch/sales";
import { shell } from "@/platform/business/overview";
import { withTenant } from "@/shared/db/tenant";
import { data, salesPage } from "../../page-guard";
import { meetingSel } from "../detail";
import { MeetingDetail } from "./MeetingDetail";

export const metadata: Metadata = { title: "Meeting" };

/** Design: Meetings → Meeting (3.13). Brief, agenda, likely questions and the outcome after the meeting. */
export default async function Meeting({ params }: { params: Promise<{ id: string }> }) {
  const actor = (await salesPage())!;
  const { id } = await params;
  const m = data(await S.meetingDetail(actor, id));
  if (!m) notFound();
  const [sel, board, sh] = await Promise.all([meetingSel(actor, m), S.meetingBoard(actor),
    withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as "sales" }, (q) => shell(q, actor.tenantId!, actor.userId))]);
  const b = data(board);
  const seen = new Set<string>();
  const others = [m, ...b.upcoming, ...b.needs].filter((x) => (seen.has(x.id) ? false : (seen.add(x.id), true))).slice(0, 40).map((x) => ({ id: x.id, label: `${x.lead} · ${x.when}` }));
  return <MeetingDetail sel={sel} others={others} readOnly={sh.readOnly} />;
}
