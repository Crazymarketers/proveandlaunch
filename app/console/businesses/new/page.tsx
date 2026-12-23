/**
 * Page `/console/businesses/new`. Permission checked on the server: `business.manage_all`.
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { priceBook } from "@/platform/admin/console";
import { PRESETS } from "@/platform/integrations/routing";
import { RUN_INDUSTRIES } from "@/platform/identity/run-intake";
import { NewBusiness } from "./NewBusiness";

export const metadata: Metadata = { title: "Create a business" };

/** Design: flow-sa-06-newcompany */
export default async function NewBusinessPage() {
  const actor = await requireActor("business.manage_all");
  const plans = await withPlatform({ userId: actor.userId }, async (q) => (await priceBook(q)).plans);
  return <NewBusiness plans={plans.map((p) => ({ key: p.key, name: p.name, fee: p.fee, seats: p.seats, credits: p.credits }))}
    presets={Object.entries(PRESETS).map(([name, v]) => ({ name, description: v.description }))}
    industries={RUN_INDUSTRIES.map((x) => ({ industry: x.industry, results: [...x.results] }))} />;
}
