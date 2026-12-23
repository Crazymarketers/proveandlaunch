/**
 * Page `/console/research`. Permission checked on the server: `platform.research`.
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { engines, planLimits, seeingAndListening, usageByBusiness } from "@/products/prove/research/console";
import { ResearchConsoleView } from "./ResearchConsoleView";

export const metadata: Metadata = { title: "Research engines" };

/**
 * Super admin: research engines, usage and margin by business, seeing and listening (the media service), plan limits. No console design exists for these, so the
 * page uses the console's own patterns (page head, KPI row, tables, confirm dialogs). Engine names show here only.
 */
export default async function ResearchConsole({ searchParams }: PageProps<"/console/research">) {
  const actor = await requireActor("platform.research");
  const sp = await searchParams;
  const month = typeof sp.month === "string" && /^\d{4}-\d{2}$/.test(sp.month) ? sp.month : undefined;
  // One after another: each opens its own transaction, and a Worker request keeps its database use small.
  const eng = await engines(actor);
  const usage = await usageByBusiness(actor, { month });
  const media = await seeingAndListening(actor, { month });
  const limits = await planLimits(actor);
  const now = new Date();
  const months = Array.from({ length: 6 }, (_, i) => {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    return { value: d.toISOString().slice(0, 7), label: d.toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" }) };
  });
  return <ResearchConsoleView engines={eng} usage={usage} media={media} limits={limits} month={month ?? months[0].value} months={months} />;
}
