/**
 * Page `/console/privacy`. Permission checked on the server: `privacy.manage`.
 */

import type { Metadata } from "next";
import * as P from "@/platform/privacy";
import "./erasers"; // every module's part of a deletion, so privacy never imports them
import { requireActor } from "@/shared/security/request-context";
import { fullDate, num, shortDate } from "@/shared/format";
import { PrivacyView, type PrivacyProps } from "./PrivacyView";

export const metadata: Metadata = { title: "Opt-outs & deletion" };
export const dynamic = "force-dynamic";

const must = <T,>(r: P.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const daysLeft = (d: Date) => Math.ceil((d.getTime() - Date.now()) / 86_400_000);

/** Integration Rulebook 2: one opt-out list for every business, and deletion within 30 days of a request. */
export default async function Privacy() {
  const actor = await requireActor("privacy.manage");
  const requests = must(await P.deletionRequests(actor));
  const optOuts = must(await P.optOutList(actor));
  const props: PrivacyProps = {
    open: requests.filter((r) => r.status === "open").map((r) => {
      const left = daysLeft(r.dueAt);
      return { id: r.id, masked: r.masked, contact: r.contact, confirmWith: r.confirmWith ?? "", note: r.note,
        line: [P.CHANNEL_LABEL[r.channel] ?? r.channel, `received ${shortDate(r.receivedAt)}`, r.business].filter(Boolean).join(" · "),
        due: left < 0 ? `${-left} ${left === -1 ? "day" : "days"} late` : left === 0 ? "Due today" : `${left} ${left === 1 ? "day" : "days"} left`,
        urgency: left <= 0 ? "late" : left <= P.WARN_DAYS ? "soon" : "ok",
        matches: r.matches && r.matches.people ? `Held by ${num(r.matches.businesses)} ${r.matches.businesses === 1 ? "business" : "businesses"} · ${num(r.matches.people)} ${r.matches.people === 1 ? "record" : "records"}` : "No business holds their data" };
    }),
    closed: requests.filter((r) => r.status !== "open").slice(0, 50).map((r) => ({ id: r.id, masked: r.masked,
      status: r.status === "done" ? "Deleted" : "Closed",
      line: r.status === "done" ? `${num(r.result.people ?? 0)} ${(r.result.people ?? 0) === 1 ? "record" : "records"} in ${num(r.result.businesses ?? 0)} ${(r.result.businesses ?? 0) === 1 ? "business" : "businesses"} · ${fullDate(r.closedAt ?? r.receivedAt)}`
        : `${r.closeReason ?? "Closed"} · ${fullDate(r.closedAt ?? r.receivedAt)}` })),
    optOuts: optOuts.map((o) => ({ id: o.id, masked: o.masked, kind: o.kind === "email" ? "Email" : "Phone", source: P.SOURCE_LABEL[o.source] ?? o.source,
      business: o.business, note: o.note, when: shortDate(o.createdAt) })),
  };
  return <PrivacyView {...props} />;
}
