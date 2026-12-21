/**
 * Layout for `/sms`. Permission checked on the server: `sms.send` (via smsPage; a business without the SMS add-on gets a
 * 403, other roles see the permission-denied state).
 *
 * SMS is its own area (owner, 14 Dec 2026), not part of Marketing: it needs only the SMS add-on, so a business with
 * Launch or Run and SMS but no Prove can send. Since 20 Dec 2026 every department has its own SMS space here (Sales
 * SMS, Research SMS, ...): the shell names the space after the person's department, and the menu adds Send SMS,
 * Reports and, for the owner, Allowances. It uses the same shell as the Marketing workspace, with its own menu.
 */

import type { ReactNode } from "react";
import { MarketingShell } from "@/components/marketing/MarketingShell";
import { shell } from "@/modules/business/overview";
import { can, roleLabel } from "@/modules/identity/permissions";
import { myReseller } from "@/modules/billing/resellers";
import { resellerBrand, shellBrand } from "@/modules/business/white-label";
import { myOff } from "@/modules/messaging/features";
import { myBanners, unreadNotices } from "@/modules/messaging/notices";
import { Banners } from "@/components/sms/Banners";
import { withTenant } from "@/shared/db/tenant";
import { initials } from "@/shared/format";
import { smsPage } from "./guard";
import { NoSms } from "./NoSms";
import { SPACES } from "./departments";
import "@/styles/sales.css";

// The SMS menu, in order. Developers (keys, webhook) only for SMS managers; the page checks that on the server too.
const ICONS = {
  send: "M4 12l16-8-6 16-2-7z",
  reports: "M5 19V9M10 19V5M15 19v-7M20 19v-4M3 19h18",
  allowances: "M12 3v18M7 7h7a3 3 0 010 6H9a3 3 0 000 6h8",
  campaigns: "M4 5h16v11H9l-5 4zM8 10h8M8 13h5",
  contacts: "M5 4h12a2 2 0 012 2v12a2 2 0 01-2 2H5zM9 10a2 2 0 104 0 2 2 0 00-4 0M7.5 16a3.5 3.5 0 017 0M3 8h2M3 12h2M3 16h2",
  replies: "M4 4h16v12H5.2L4 17.2zM8 9h8",
  senders: "M4 6h16M4 12h10M4 18h7",
  developers: "M8 8l-4 4 4 4M16 8l4 4-4 4M13 6l-2 12",
  wallet: "M4 7h14a2 2 0 012 2v9a2 2 0 01-2 2H4zM4 7V6a2 2 0 012-2h10M15 13.5h2",
  customers: "M8 11a3 3 0 100-6 3 3 0 000 6zM16 11a3 3 0 100-6M2 20a6 6 0 0112 0M14 14.5a6 6 0 018 5.5",
  notices: "M6 16V11a6 6 0 0112 0v5l2 2H4zM10 20a2 2 0 004 0",
  support: "M12 21a9 9 0 100-18 9 9 0 000 18zM9.5 9.5a2.5 2.5 0 014.6 1.3c0 1.7-2.1 2-2.1 3.2M12 17h.01",
  voice: "M6 3h3l1.5 4.5-2 1.5a11 11 0 006.5 6.5l1.5-2L21 15v3a2 2 0 01-2 2A16 16 0 014 5a2 2 0 012-2z",
  email: "M3 6h18v12H3zM3 7l9 6 9-6",
  bills: "M7 2h10v20H7zM10 18h4M4 8h3M4 12h3",
  ussd: "M8 2h8v20H8zM11 5h2M10 9h1M13 9h1M10 12h1M13 12h1M10 15h1M13 15h1",
  account: "M12 3l8 3v6c0 4.5-3.4 8.2-8 9-4.6-.8-8-4.5-8-9V6zM9 12l2 2 4-4",
};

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
  const items = [
    { key: "send", label: "Send SMS", href: "/sms/send", icon: ICONS.send },
    { key: "campaigns", label: "Campaigns", href: "/sms/campaigns", icon: ICONS.campaigns },
    // Voice SMS (phase 5a, 0101): a recorded or read-out message phoned to a list.
    { key: "voice", label: "Voice SMS", href: "/sms/voice", icon: ICONS.voice },
    // Email newsletters (phase 5b, 0102): sent through bulk email partners, never platform email.
    { key: "email", label: "Email newsletters", href: "/sms/email", icon: ICONS.email },
    // The super admin can switch the address book off for a business (migration 0098); the server refuses it anyway.
    ...(off.includes("address_book") ? [] : [{ key: "contacts", label: "Address book", href: "/sms/contacts", icon: ICONS.contacts }]),
    { key: "reports", label: "Reports", href: "/sms/reports", icon: ICONS.reports },
    { key: "replies", label: "Inbox", href: "/sms/replies", icon: ICONS.replies },
    { key: "senders", label: "Sender IDs", href: "/sms/senders", icon: ICONS.senders },
    { key: "wallet", label: "Wallet", href: "/sms/wallet", icon: ICONS.wallet },
    // Notices (0099): the unread count from the last 30 days rides in the label, so a screen reader hears it too.
    { key: "notices", label: unread ? `Notices (${unread > 99 ? "99+" : unread})` : "Notices", href: "/sms/notices", icon: ICONS.notices },
    // Support and complaints (BetaSMS spec phase 4b, 0100): everyone who sends can ask us.
    { key: "support", label: "Support", href: "/sms/support", icon: ICONS.support },
    // Resellers (BetaSMS spec phase 3): only the owner of a business the super admin made a reseller sees Customers.
    ...(reseller ? [{ key: "customers", label: "Customers", href: "/sms/customers", icon: ICONS.customers }] : []),
    ...(g.allocate ? [{ key: "allowances", label: "Allowances", href: "/sms/allowances", icon: ICONS.allowances }] : []),
    // Airtime and bills (phase 5c, 0103): spends the business's money outside SMS, so the owner only (S-315).
    ...(actor.role === "owner" && !off.includes("bills") ? [{ key: "bills", label: "Airtime & bills", href: "/sms/bills", icon: ICONS.bills }] : []),
    // USSD menus (phase 5d, 0104): the owner and marketing leads, like keys and webhooks.
    ...(g.manage && !off.includes("ussd") ? [{ key: "ussd", label: "USSD menus", href: "/sms/ussd", icon: ICONS.ussd }] : []),
    { key: "developers", label: "Developers", href: "/sms/developers", icon: ICONS.developers },
    // Sign-out time and ID checks (BetaSMS spec phase 3b): business settings, so the owner only.
    ...(actor.role === "owner" ? [{ key: "account", label: "Account", href: "/sms/account", icon: ICONS.account }] : []),
  ];
  return (
    <MarketingShell business={s.business} me={s.me} initials={initials(s.me || s.business)} roleLabel={roleLabel(actor.role)} isOwner={actor.role === "owner"}
      items={items} waiting={0} readOnly={s.readOnly} brand={brand} area={{ label: SPACES[g.department].name, home: "/sms" }} paused="sending is paused"
      accountHref={can(actor, "marketing.workspace", { tenantId: actor.tenantId }) ? "/marketing/account" : null}>
      {/* Banners from us (0099): a delivery problem, news or an offer, above every SMS page. */}
      {banners.length > 0 && <Banners banners={banners} />}
      {children}
    </MarketingShell>
  );
}
