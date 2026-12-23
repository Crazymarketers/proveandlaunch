/**
 * Page `/app/activity`. Permission checked on the server: `business.settings` (via ownerPage: a signed-in business member, then this permission; others see the "Only the owner" state).
 */

import type { Metadata } from "next";
import { activity } from "@/platform/business/overview";
import { listPeople } from "@/platform/identity/directory";
import { OwnerOnly } from "@/components/business/OwnerOnly";
import { whenWithTime } from "@/shared/format";
import { asOwner, ownerPage } from "../owner";
import { ActivityView } from "./ActivityView";

export const metadata: Metadata = { title: "Activity" };

/**
 * Design: flow-biz-12-activity. Only this business's entries, and never provider names (see overview.activity).
 * `?who=<person>` (linked from Team → person) narrows to one person on the server, so the newest entries are theirs and
 * not whatever of theirs fell inside the business's newest 500.
 */
export default async function Activity({ searchParams }: PageProps<"/app/activity">) {
  const actor = await ownerPage("business.settings");
  if (!actor) return <OwnerOnly />;
  const sp = await searchParams;
  const want = typeof sp.who === "string" ? sp.who : null;
  const [rows, people] = await asOwner(actor, async (q, t) => {
    const team = (await listPeople(q, t)).filter((u) => u.status === "active").map((u) => ({ id: u.id, name: u.name }));
    const who = want && team.some((u) => u.id === want) ? want : null;
    return [await activity(q, t, { who, limit: who ? 1000 : 500 }), team.map((u) => ({ ...u, on: u.id === who }))] as const;
  });
  return <ActivityView rows={rows.map((a) => ({ id: a.id, t: new Date(a.at).getTime(), when: whenWithTime(a.at), who: a.who, action: a.action, detail: a.detail }))}
    people={people.map(({ id, name }) => ({ id, name }))} person={people.find((p) => p.on)?.id ?? null} />;
}
