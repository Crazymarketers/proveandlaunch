/**
 * Layout for `/sms`. Permission checked on the server: `sms.send` (via smsPage; a business without the SMS add-on gets a
 * 403, other roles see the permission-denied state).
 *
 * SMS is its own area (owner, 14 Dec 2026), not part of Marketing: it needs only the SMS add-on, so a business with
 * Launch or Run and SMS but no Prove can send. Since 20 Dec 2026 every department has its own SMS space here (Sales
 * SMS, Research SMS, ...), named at the top of its pages. The menu calls the whole area Messaging, since it also holds
 * voice SMS, email newsletters and USSD (owner, 22 Dec 2026). It uses the same shell as the Marketing workspace.
 */

import type { ReactNode } from "react";
import { PartsProvider } from "@/components/parts/PartLink";
import { businessMenu } from "@/components/menu/business-menu";
import { MarketingShell } from "@/components/marketing/MarketingShell";
import { shell } from "@/platform/business/overview";
import { can, roleLabel } from "@/platform/identity/permissions";
import { myReseller } from "@/platform/billing/resellers";
import { resellerBrand, shellBrand } from "@/platform/business/white-label";
import { myOff } from "@/products/messaging/messaging/features";
import { myBanners, unreadNotices } from "@/products/messaging/messaging/notices";
import { Banners } from "@/components/sms/Banners";
import { withTenant } from "@/shared/db/tenant";
import { initials } from "@/shared/format";
import { smsPage } from "./guard";
import { NoSms } from "./NoSms";
import "@/styles/sales.css";

export default async function SmsLayout({ children }: { children: ReactNode }) {
  const g = await smsPage();
  if (!g) {
    return <div className="pc bx" style={{ minHeight: "100vh", padding: "40px 16px", background: "#F8F7F4" }}><main id="main"><NoSms /></main></div>;
  }
  const { actor } = g;
  const [s, reseller, off, unread, banners, sold] = await withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as "owner" },
    async (q) => [await shell(q, actor.tenantId!, actor.userId), g.canTopUp ? (await myReseller(q)).isReseller : false, await myOff(q),
      await unreadNotices(q), await myBanners(q), await resellerBrand(q)] as const);
  // A reseller's customer that hasn't branded its own app sees its reseller's look here (white-label, 0121).
  const brand = s.brand ?? (sold ? shellBrand(sold) : null);
  return (
    <MarketingShell business={s.business} me={s.me} initials={initials(s.me || s.business)} roleLabel={roleLabel(actor.role)} isOwner={actor.role === "owner"}
      nav={businessMenu(actor, { smsOff: off, unread, reseller, branded: !!brand })} readOnly={s.readOnly} brand={brand} area={{ label: "Messaging", home: "/sms" }} paused="sending is paused"
      accountHref={can(actor, "marketing.workspace", { tenantId: actor.tenantId }) ? "/marketing/account" : null}>
      {/* Banners from us (0099): a delivery problem, news or an offer, above every SMS page. */}
      {banners.length > 0 && <Banners banners={banners} />}
      <PartsProvider off={actor.partsOff}>{children}</PartsProvider>
    </MarketingShell>
  );
}
