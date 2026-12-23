/**
 * Page `/app/billing/plan`. Design: flow-biz-09-plan. The owner compares plans and switches; the change runs through billing on the server.
 * Permission checked on the server: `billing.manage`.
 */
import type { Metadata } from "next";
import { plans } from "@/platform/business/overview";
import { OwnerOnly } from "@/components/business/OwnerOnly";
import { asOwner, ownerPage } from "../../owner";
import { PlanView } from "./PlanView";

export const metadata: Metadata = { title: "Change plan" };

export default async function Plan() {
  const actor = await ownerPage("billing.manage");
  if (!actor) return <OwnerOnly />;
  const p = await asOwner(actor, (q, t) => plans(q, t));
  return <PlanView current={p.current} seatsUsed={p.seatsUsed} plans={p.plans.map((x) => ({ key: x.key, name: x.name, fee: x.fee, seats: x.seats, credits: x.credits }))} />;
}
