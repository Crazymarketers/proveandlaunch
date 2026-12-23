/**
 * Page `/sales/inbox/[id]`. Permission checked on the server: `sales.workspace` (via salesPage). A salesperson opens only
 * replies on their own leads (row-level security); anything else is "not found".
 */

import type { Metadata } from "next";
import { notFound } from "next/navigation";
import * as S from "@/products/launch/sales";
import { shell } from "@/platform/business/overview";
import { withTenant } from "@/shared/db/tenant";
import { data, salesPage } from "../../page-guard";
import { replyDetail } from "../detail";
import { ThreadView } from "./ThreadView";

export const metadata: Metadata = { title: "Message thread" };

/** Design: Inbox → Message (3.8). The conversation, the outcome tag and the reply box. */
export default async function Thread({ params }: { params: Promise<{ id: string }> }) {
  const actor = (await salesPage())!;
  const { id } = await params;
  if (!/^\d{1,18}$/.test(id)) notFound();
  const [res, sh] = await Promise.all([S.inbox(actor), withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as "sales" }, (q) => shell(q, actor.tenantId!, actor.userId))]);
  const items = data(res).items;
  const item = items.find((i) => i.id === Number(id));
  if (!item) notFound();
  const sel = await replyDetail(actor, item);
  return <ThreadView sel={sel} readOnly={sh.readOnly} others={items.filter((i) => !i.done || i.id === item.id).slice(0, 50).map((i) => ({ id: i.id, label: `${i.name} · ${i.company}` }))} />;
}
