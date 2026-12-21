/**
 * The tabs across the console's SMS gateway pages (design sa-01). Links, so each tab is its own page with its own
 * loading and error state, and the browser's back button works. Counts come from the page.
 */

import Link from "next/link";

const TABS = [
  ["overview", "/console/sms", "Overview"], ["partners", "/console/sms/partners", "Partners"], ["routes", "/console/sms/routes", "Routes & prices"],
  ["senders", "/console/sms/senders", "Sender IDs"], ["countries", "/console/sms/countries", "Replies by country"],
  ["traffic", "/console/sms/traffic", "Traffic"], ["queues", "/console/sms/queues", "Queues & speed"], ["connections", "/console/sms/connections", "SMPP & HTTP"],
  ["numbers", "/console/sms/numbers", "Unreachable numbers"],
  ["words", "/console/sms/words", "Spam words"],
  ["wallet", "/console/sms/wallet", "Wallet & promos"],
  ["resellers", "/console/sms/resellers", "Resellers"],
  ["features", "/console/sms/features", "Feature switches"],
  ["kyc", "/console/sms/kyc", "ID checks"],
  ["notices", "/console/sms/notices", "Banners & alerts"],
  ["support", "/console/sms/support", "Support"],
  ["voice", "/console/sms/voice", "Voice SMS"],
  ["email", "/console/sms/email", "Email newsletters"],
  ["bills", "/console/sms/bills", "Airtime & bills"],
  ["ussd", "/console/sms/ussd", "USSD"],
  ["handsets", "/console/sms/handsets", "Test handsets"],
  ["lookups", "/console/sms/lookups", "Number lookups"],
] as const;

/** Which tab is open. */
export type SmsTab = (typeof TABS)[number][0];

/** Renders the tabs; `counts` puts a small number after a tab's name. */
export function SmsTabs({ on, counts }: { on: SmsTab; counts: Partial<Record<SmsTab, number>> }) {
  return (
    <nav className="tabs" aria-label="SMS gateway">
      {TABS.map(([k, href, label]) => (
        <Link key={k} href={href} className={"tab" + (k === on ? " on" : "")} aria-current={k === on ? "page" : undefined}>
          {label}{counts[k] ? <span className="num">{counts[k]}</span> : null}
        </Link>
      ))}
    </nav>
  );
}
