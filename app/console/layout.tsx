/**
 * Layout for `/console`. Permission checked on the server: `platform.console`.
 */

import type { ReactNode } from "react";
import { consoleMenu, consolePages } from "@/components/menu/console-menu";
import { ConsoleShell } from "@/components/ui/ConsoleShell";
import { requireActor } from "@/shared/security/request-context";
import { getSession } from "@/platform/identity/sessions";
import { sessionToken } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { businesses, currentIncident, failingProviders, headerHealth, openAlertCount, providerNames } from "@/platform/admin/console";
import { initials } from "@/shared/format";

export default async function ConsoleLayout({ children }: { children: ReactNode }) {
  const actor = await requireActor("platform.console");
  const me = await getSession(await sessionToken());
  const data = await withPlatform({ userId: actor.userId }, async (q) => {
    // One transaction, one connection: queries run one after another.
    const alerts = await openAlertCount(q);
    const inc = await currentIncident(q);
    const list = await businesses(q);
    const partners = await providerNames(q);
    const failing = await failingProviders(q);
    return { alerts, inc, list, partners, failing };
  });
  return (
    <ConsoleShell
      user={{ name: me?.name ?? "Staff", initials: initials(me?.name ?? "S") }}
      nav={consoleMenu(actor, data.alerts)}
      pages={consolePages(actor)}
      health={headerHealth(data.inc?.status ?? null, data.failing)}
      search={[
        ...data.list.map((b) => ({ label: b.name, type: "Business" as const, href: `/console/businesses/${b.id}` })),
        ...data.partners.map((p) => ({ label: p.name, type: "Partner" as const, href: `/console/integrations/${encodeURIComponent(p.key)}` })),
      ]}
    >
      {children}
    </ConsoleShell>
  );
}
