/**
 * Page `/app/billing/credits`. Design: flow-biz-10-credits. The owner buys a credit pack; payment happens on the payment partner's page.
 * Permission checked on the server: `billing.manage`.
 */
import type { Metadata } from "next";
import { credits } from "@/platform/business/overview";
import { OwnerOnly } from "@/components/business/OwnerOnly";
import { asOwner, ownerPage } from "../../owner";
import { CreditsView } from "./CreditsView";

export const metadata: Metadata = { title: "Buy credits" };

export default async function Credits({ searchParams }: PageProps<"/app/billing/credits">) {
  const actor = await ownerPage("billing.manage");
  if (!actor) return <OwnerOnly />;
  const c = await asOwner(actor, (q, t) => credits(q, t));
  const sp = await searchParams;
  return <CreditsView checkout={typeof sp.checkout === "string" ? sp.checkout : null} connected={c.connected} balance={c.balance} packs={c.packs} ops={c.ops} />;
}
