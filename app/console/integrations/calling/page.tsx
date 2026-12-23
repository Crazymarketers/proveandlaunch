/**
 * Page `/console/integrations/calling`. Console only: the voice account's webhook key, the national Do Not Call list, and businesses' carrier texting registrations.
 * Permission checked on the server: `integrations.manage`.
 */
import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { tenantNames } from "@/platform/identity/directory";
import * as I from "@/platform/integrations";
import { isLive } from "@/platform/integrations/live";
import { dayMonth, whenWithTime } from "@/shared/format";
import { CallingView, type CallingProps } from "./CallingView";

export const metadata: Metadata = { title: "Calling and texting" };

export default async function Calling() {
  const actor = await requireActor("integrations.manage");
  const props = await withPlatform({ userId: actor.userId }, async (q): Promise<CallingProps> => {
    const regs = await I.calling.listRegistrations(q, actor);
    const names = await tenantNames(q, regs.map((r) => r.tenantId));
    const dnc = await I.calling.dncStatus(q);
    return {
      live: isLive("Telnyx"), webhookKey: await I.hasWebhookSecret(q, "Telnyx"),
      dnc: { refreshed: dnc.refreshedAt ? dayMonth(dnc.refreshedAt) : null, fresh: dnc.fresh, listed: dnc.listed, areaCodes: dnc.areaCodes, days: I.DNC_REFRESH_DAYS },
      cost: I.REGISTRATION_COST_USD,
      registrations: regs.map((r) => ({ tenantId: r.tenantId, business: names.get(r.tenantId) ?? "A removed business", status: r.status, legalName: r.summary.legalName, displayName: r.summary.displayName,
        useCase: r.summary.useCase, einMasked: r.summary.einMasked, note: r.note, updated: whenWithTime(r.updatedAt), submitted: r.submittedAt ? whenWithTime(r.submittedAt) : null, carrier: r.campaignStatus })),
    };
  });
  return <CallingView {...props} />;
}
