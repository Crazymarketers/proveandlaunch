import { describe, it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("@/app/sms/actions", () => ({ addCampaignNumbers: vi.fn(), addGroupsToCampaign: vi.fn(), campaignBreakdown: vi.fn(), createCampaign: vi.fn(), replyOption: vi.fn(), startCampaign: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => {}, refresh: () => {} }) }));

import { SendView } from "@/app/sms/send/SendView";

/*
 * The Send SMS page as the owner laid it out (22 Dec 2026): numbers typed with commas or Bulk, one message box, Send
 * now or Schedule, and a way to add more messages. Nothing about the old 1,000-number limit or "bigger list" detour.
 */
const prices = { marketing: { mtn: 1_000_000, airtel: 1_000_000, glo: 1_000_000, "9mobile": 1_000_000, other: null }, transactional: {} };
const base = { prices, senders: [{ sender: "ShopNG", country: "NG" }], transactionalOn: false, balanceUcr: 5_000_000, canTopUp: true, allowance: { kind: "owner", leftUcr: null } };

describe("the Send SMS page", () => {
  it("opens on numbers typed with commas, one message, Send now or Schedule, and Add another message", () => {
    const html = renderToStaticMarkup(<SendView {...base} groups={[]} />);
    expect(html).toContain("Phone numbers, separated by commas");
    expect(html).toMatch(/>Type numbers<\/button>.*>Bulk<\/button>/);
    expect(html).toMatch(/>Send now<\/button>.*>Schedule<\/button>/);
    expect(html).toContain("Add another message");
    expect(html).toContain("Add numbers to see the cost");
    // The DND note is on the page before any cost is shown (owner, 22 Dec 2026).
    expect(html).toContain("SMS rates may vary because of DND numbers");
    expect(html).not.toContain("1,000");
    // Only one primary action on the form until the cost is checked.
    expect(html.match(/btn lime/g)?.length).toBe(1);
  });
  it("shows the transactional choice only to a business that has it", () => {
    expect(renderToStaticMarkup(<SendView {...base} groups={[]} />)).not.toContain("Type of message");
    expect(renderToStaticMarkup(<SendView {...base} transactionalOn groups={[]} />)).toContain("Type of message");
  });
});
