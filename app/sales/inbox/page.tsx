/**
 * Page `/sales/inbox`. Permission checked on the server: `sales.workspace` (via salesPage; others see the restricted
 * state from the sales layout). A salesperson sees replies on their own leads; the owner sees the team's and can narrow
 * to one person. The words of a reply show only to the person whose mailbox received it (see products/launch/sales/inbox.ts).
 */

import type { Metadata } from "next";
import * as S from "@/products/launch/sales";
import * as AP from "@/platform/ai/autopilot";
import { shell } from "@/platform/business/overview";
import { withTenant } from "@/shared/db/tenant";
import { ago } from "@/shared/format";
import { data, salesPage, seesTeam } from "../page-guard";
import { replyDetail } from "./detail";
import { InboxView } from "./InboxView";

export const metadata: Metadata = { title: "Inbox" };

/** Design: Inbox (3.7). Replies on the left, the conversation and reply box in the middle, what the rules understood on the right. */
export default async function Inbox({ searchParams }: { searchParams: Promise<{ r?: string; tab?: string; box?: string }> }) {
  const actor = (await salesPage())!;
  const sp = await searchParams;
  const box = typeof sp.box === "string" ? sp.box.slice(0, 64) : "all";
  const [res, ap, running, mail, sh] = await Promise.all([S.inbox(actor, { box }), AP.settings(actor), AP.runsRunning(actor), S.myMailboxStatus(actor).catch(() => null),
    withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as "sales" }, (q) => shell(q, actor.tenantId!, actor.userId))]);
  const { items, boxes } = data(res);
  const tab = S.INBOX_TABS.some(([k]) => k === sp.tab) ? (sp.tab as S.InboxTab) : "need";
  const inTab = items.filter((i) => i.tabs.includes(tab));
  const pick = items.find((i) => String(i.id) === sp.r) ?? inTab[0] ?? null;
  const sel = pick ? await replyDetail(actor, pick) : null;
  const mb = mail?.ok ? mail.data.mailbox : null;
  const s = data(ap);
  return (
    <InboxView
      me={sh.me} business={sh.business} readOnly={sh.readOnly}
      tab={tab} box={boxes.some((b) => b.k === box) ? box : boxes[0].k} boxes={boxes} isOwner={actor.role === "owner"}
      mailbox={mb?.state === "connected" ? { label: `${mb.label} · ${mb.address}`, readsReplies: mb.readsReplies, ok: true } : mb?.state === "needs_reconnect"
        ? { label: "Mailbox needs reconnecting", readsReplies: false, ok: false } : mb?.state === "demo" ? { label: "Demo mailbox (nothing is really sent)", readsReplies: true, ok: true } : { label: "No mailbox connected", readsReplies: false, ok: false }}
      tabs={S.INBOX_TABS.map(([k, l]) => ({ k, l, c: items.filter((i) => i.tabs.includes(k)).length }))}
      need={items.filter((i) => i.tabs.includes("need")).length}
      threads={inTab.map((i) => ({ id: i.id, name: i.name, company: i.company, when: ago(i.at), snip: i.text ?? i.textNote ?? "Reply received", kind: S.REPLY_KIND[i.kind].label, kindTag: S.REPLY_KIND[i.kind].tag,
        done: i.done, owner: seesTeam(actor) ? i.ownerName : "", on: i.id === pick?.id }))}
      sel={sel}
      afu={{ presets: s.presets, maxTouches: s.maxTouches, canManage: s.canManage, running: data(running) }}
    />
  );
}
