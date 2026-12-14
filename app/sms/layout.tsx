/**
 * Layout for `/sms`. Permission checked on the server: `sms.send` (via smsPage; a business without the SMS add-on gets a
 * 403, other roles see the permission-denied state).
 *
 * SMS is its own area (owner, 14 Dec 2026), not part of Marketing: it needs only the SMS add-on, so a business with
 * Launch or Run and SMS but no Prove can send. It uses the same shell as the Marketing workspace, with its own menu.
 */

import type { ReactNode } from "react";
import { MarketingShell } from "@/components/marketing/MarketingShell";
import { shell } from "@/modules/business/overview";
import { can, roleLabel } from "@/modules/identity/permissions";
import { withTenant } from "@/shared/db/tenant";
import { initials } from "@/shared/format";
import { smsPage } from "./guard";
import { NoSms } from "./NoSms";
import "@/styles/sales.css";

// The SMS menu, in order. Developers (keys, webhook) only for SMS managers; the page checks that on the server too.
const ICONS = {
  campaigns: "M4 5h16v11H9l-5 4zM8 10h8M8 13h5",
  replies: "M4 4h16v12H5.2L4 17.2zM8 9h8",
  senders: "M4 6h16M4 12h10M4 18h7",
  developers: "M8 8l-4 4 4 4M16 8l4 4-4 4M13 6l-2 12",
};

export default async function SmsLayout({ children }: { children: ReactNode }) {
  const g = await smsPage();
  if (!g) {
    return <div className="pc bx" style={{ minHeight: "100vh", padding: "40px 16px", background: "#F8F7F4" }}><main id="main"><NoSms /></main></div>;
  }
  const { actor } = g;
  const s = await withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as "owner" }, (q) => shell(q, actor.tenantId!, actor.userId));
  const items = [
    { key: "campaigns", label: "Campaigns", href: "/sms/campaigns", icon: ICONS.campaigns },
    { key: "replies", label: "Inbox", href: "/sms/replies", icon: ICONS.replies },
    { key: "senders", label: "Sender IDs", href: "/sms/senders", icon: ICONS.senders },
    ...(g.manage ? [{ key: "developers", label: "Developers", href: "/sms/developers", icon: ICONS.developers }] : []),
  ];
  return (
    <MarketingShell business={s.business} me={s.me} initials={initials(s.me || s.business)} roleLabel={roleLabel(actor.role)} isOwner={actor.role === "owner"}
      items={items} waiting={0} readOnly={s.readOnly} brand={s.brand} area={{ label: "SMS", home: "/sms" }} paused="sending is paused"
      accountHref={can(actor, "marketing.workspace", { tenantId: actor.tenantId }) ? "/marketing/account" : null}>
      {children}
    </MarketingShell>
  );
}
