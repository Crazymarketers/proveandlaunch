/**
 * Page `/console/sms/numbers`. Permission checked on the server: `platform.sms.manage`.
 *
 * Numbers that never receive texts (owner, 20 Dec 2026), and since 23 Dec every number we have sent to, delivered or
 * not (migration 0126): the book the platform learns from every business's delivery results plus the numbers the
 * super admin blocks, the rules that decide when a number counts, which businesses are
 * checked against it (charged as usual, or free so they keep the saving), and what that saved over the last 30 days.
 * Numbers in the list come back with their last three digits hidden (messaging.reach_list); a whole number is shown
 * only when the super admin types it into the search.
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { listTenants } from "@/platform/identity/directory";
import { listReach, listReachBusinesses, lookupNumber, reachOverview, reachSavings, smsTabCounts } from "@/products/messaging/messaging";
import { SmsTabs } from "../SmsTabs";
import { NumbersView } from "./NumbersView";

export const metadata: Metadata = { title: "SMS unreachable numbers" };

/** The savings window the page shows. */
const SAVINGS_DAYS = 30;

export default async function SmsNumbers({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const actor = await requireActor("platform.sms.manage");
  const sp = await searchParams;
  const one = (k: string) => (typeof sp[k] === "string" && sp[k] ? (sp[k] as string) : undefined);
  const filter = { kind: one("kind"), country: one("country"), page: one("page") };
  const to = new Date();
  const from = new Date(to.getTime() - SAVINGS_DAYS * 86_400_000);
  const q = one("q")?.slice(0, 40);
  const [overview, list, checked, savings, found, counts] = [await reachOverview(actor), await listReach(actor, filter), await listReachBusinesses(actor),
    await reachSavings(actor, from, to), q ? await lookupNumber(actor, q) : undefined, await smsTabCounts(actor)];
  const businesses = (await withPlatform({ userId: actor.userId }, (qq) => listTenants(qq))).filter((t) => t.products.sms).map((t) => ({ id: t.id, name: t.name }));
  const kinds = ["all", "delivering", "unreachable", "watching", "blocked"] as const;
  const kind = kinds.find((k) => k === filter.kind) ?? "all";
  return <NumbersView overview={overview} list={list} kind={kind} country={filter.country && /^[A-Z]{2}$/.test(filter.country) ? filter.country : ""}
    checked={checked} savings={savings} savingsDays={SAVINGS_DAYS} businesses={businesses} search={q ?? ""} found={found}
    tabs={<SmsTabs on="numbers" counts={{ partners: counts.partners, routes: counts.routes, senders: counts.senderRequests }} />} />;
}
