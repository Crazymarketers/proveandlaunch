/**
 * Page `/app/settings`. Design: flow-biz-11-settings. Sign-out choices stop at 8 hours: the security standard caps sessions there.
 * Permission checked on the server: `business.settings`.
 */
import type { Metadata } from "next";
import { billing, settings } from "@/platform/business/overview";
import * as I from "@/platform/integrations";
import * as P from "@/platform/payments";
import { userNames } from "@/platform/identity/directory";
import { can } from "@/platform/identity/permissions";
import { whenWithTime } from "@/shared/format";
import { INDUSTRIES, KEEP_RECORDINGS, SIGN_OUT_AFTER } from "@/platform/business/options";
import { OwnerOnly } from "@/components/business/OwnerOnly";
import { dayMonth } from "@/shared/format";
import { asOwner, ownerPage } from "../owner";
import { SettingsView } from "./SettingsView";
import { myTwoStep } from "@/platform/identity/two-step";
import { requestsForBusiness } from "@/platform/admin/support";
import type { SupportRow } from "./SupportAccessPanel";
import type { PhoneView } from "./PhoneTab";
import type { PaymentsView } from "./PaymentsTab";
import type { BrandedAppView } from "./BrandedAppPanel";
import { getAppBrand, PLATFORM_NAME } from "@/platform/business/white-label";

export const metadata: Metadata = { title: "Settings" };

export default async function Settings({ searchParams }: { searchParams: Promise<{ tab?: string; stripe?: string }> }) {
  const actor = await ownerPage("business.settings");
  if (!actor) return <OwnerOnly />;
  const s = await asOwner(actor, (q, t) => settings(q, t));
  const { tab, stripe } = await searchParams;
  // Connections fail on their own tab, not over the whole page.
  const conns = await asOwner(actor, (q) => I.outreach.sequencerConnections(q)).catch(() => null);
  // The phone tab fails on its own too.
  const ph = await asOwner(actor, async (q, t) => {
    // One connection per request: read in turn, not in parallel.
    return { numbers: await I.calling.numbers(q), cfg: await I.calling.settings(q), price: await I.calling.numberPrice(q), reg: await I.calling.registration(q), credits: (await billing(q, t)).credits };
  }).catch(() => null);
  const phone: PhoneView = ph && {
    numbers: ph.numbers.map((n) => ({ id: n.id, e164: n.e164, display: `(${n.e164.slice(2, 5)}) ${n.e164.slice(5, 8)}-${n.e164.slice(8)}`, status: n.status, texting: n.texting,
      monthlyCredits: n.monthlyCredits, nextCharge: n.nextChargeAt ? dayMonth(n.nextChargeAt) : null })),
    recordCalls: ph.cfg.recordCalls, price: ph.price, credits: ph.credits, consentMessage: I.CONSENT_MESSAGE,
    registration: { status: ph.reg.status, note: ph.reg.note, summary: ph.reg.summary, details: ph.reg.details, updated: ph.reg.updatedAt ? dayMonth(ph.reg.updatedAt) : null },
    useCases: Object.entries(I.USE_CASES), verticals: [...I.VERTICALS],
    sms: can(actor, "texting.manage", { tenantId: actor.tenantId }),
  };
  // Payments fail on their own tab. Coming back from Stripe asks Stripe for the account's state straight away.
  const payments: PaymentsView = await asOwner(actor, async (q, t) => {
    const back = stripe === "return" || stripe === "refresh";
    const account = back ? await P.refreshAccount(q, actor, null).catch(() => P.account(q, t)) : await P.account(q, t);
    const products = await P.products(q);
    const start = new Date(); start.setUTCDate(1); start.setUTCHours(0, 0, 0, 0);
    const sum = await P.monthSummary(q, start);
    const names = await userNames(q, sum.byUser.map((x) => x.userId));
    return {
      available: P.available(), returned: back,
      account: account && { status: account.status, displayName: account.displayName, requirementsDue: account.requirementsDue },
      products: products.map((x) => ({ id: x.id, name: x.name, description: x.description, amount: x.unitAmountCents / 100, currency: x.currency, price: P.money(x.unitAmountCents, x.currency), active: x.active })),
      month: sum.byUser.map((x) => ({ name: `${names.get(x.userId) ?? "Former team member"}${x.currency === "usd" ? "" : ` (${x.currency.toUpperCase()})`}`, sent: x.sent, paid: P.money(x.paidCents, x.currency), open: P.money(x.openCents, x.currency) })),
    };
  }).catch(() => null);
  // The branded app fails on its own panel too.
  const app: BrandedAppView = await asOwner(actor, (q, t) => getAppBrand(q, t)).then((b) => ({
    appName: b.appName ?? "", brandColour: b.brandColour, accentColour: b.accentColour, logo: b.logo,
    customDomain: b.customDomain, domainStatus: b.domainStatus, poweredBy: b.poweredBy, platformName: PLATFORM_NAME,
  })).catch(() => null);
  const rc = await asOwner(actor, (q) => I.phoneLine.announcementStatus(q));
  // Support access requests fail on their own panel, not over the whole page.
  const STATUS: Record<string, string> = { waiting: "Waiting for your answer", approved: "Approved", open: "Open", ended: "Ended", cancelled: "Withdrawn", refused: "Refused" };
  const support: SupportRow[] | null = await asOwner(actor, (q, t) => requestsForBusiness(q, t)).then((rows) => rows.map((r) => {
    const lapsed = (r.status === "approved" || r.status === "open") && r.until !== null && r.until.getTime() <= Date.now();
    const status = lapsed ? "Ended" : STATUS[r.status] ?? r.status;
    const line = `Asked ${whenWithTime(r.askedAt)}` + (!lapsed && r.until ? (r.status === "open" ? ` · open until ${whenWithTime(r.until)}` : ` · can be opened until ${whenWithTime(r.until)}`) : "");
    return { id: r.id, reason: r.reason, status, line, waiting: r.status === "waiting" };
  })).catch(() => null);
  return (
    <SettingsView
      base={{ name: s.name, website: s.website, industry: s.industry, logo: s.logo, accent: s.accent, allowedDomain: s.allowedDomain, signOutAfter: s.signOutAfter, keepRecordings: s.keepRecordings }}
      requireMfa={s.requireMfa}
      twoStep={await myTwoStep(actor).catch(() => null)}
      ringCentral={rc.available || rc.enabled ? { enabled: rc.enabled, confirmed: !!rc.confirmedAt, confirmedOn: rc.confirmedAt ? dayMonth(rc.confirmedAt) : null } : null}
      closing={s.closingRequestedAt ? dayMonth(s.closingRequestedAt) : null}
      options={{ industries: [...INDUSTRIES], signOut: Object.keys(SIGN_OUT_AFTER), keep: [...KEEP_RECORDINGS] }}
      connections={conns && conns.map((c) => ({ providerKey: c.providerKey, providerName: c.providerName, connected: c.connected, label: c.label, status: c.status,
        liveUpdates: c.liveUpdates, lastEvent: c.lastEventAt ? whenWithTime(c.lastEventAt) : null, switchedOn: c.switchedOn, lentPlatformAccount: c.lentPlatformAccount }))}
      phone={phone}
      payments={payments}
      initialTab={tab}
      support={support}
      app={app}
    />
  );
}
