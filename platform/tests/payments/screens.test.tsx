import { describe, it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {}, push() {} }) }));
vi.mock("@/app/sales/actions", () => ({ sendInvoice: vi.fn(), voidInvoice: vi.fn() }));
vi.mock("@/app/app/actions", () => ({ connectStripe: vi.fn(), checkStripe: vi.fn(), disconnectStripe: vi.fn(), saveProduct: vi.fn(), setProductActive: vi.fn() }));

const { InvoicePanel } = await import("@/app/sales/leads/[id]/InvoicePanel");
const { PaymentsTab } = await import("@/app/app/settings/PaymentsTab");
type InvoiceData = import("@/app/sales/leads/[id]/InvoicePanel").InvoiceData;
type PaymentsView = import("@/app/app/settings/PaymentsTab").PaymentsView;

/** Every new screen's states: empty, error, success, not allowed yet (set-up states) and the provider rule. */
const product = { id: "11111111-1111-4111-8111-111111111111", name: "Website audit", price: "$499.00", unitCents: 49900, currency: "usd" };
const inv = (o: Partial<NonNullable<InvoiceData>["invoices"][number]> = {}) => ({ id: "i1", number: "INV-0001", amount: "$499.00", status: "open", statusLabel: "Sent", payUrl: "https://invoice.stripe.test/in_1",
  pdfUrl: null, sent: "sent today", canVoid: true, lines: "Website audit", problem: null, ...o });
const panel = (d: InvoiceData, isOwner = false) => renderToStaticMarkup(<InvoicePanel leadId="l1" name="Maria Lopez" data={d} isOwner={isOwner} />);

describe("invoice panel on the lead", () => {
  it("error state offers a retry", () => {
    const h = panel(null);
    expect(h).toContain("We couldn’t load invoices. Nothing was changed.");
    expect(h).toContain("Try again");
  });
  it("tells a salesperson to ask the owner, and gives the owner a link, when payments aren't ready", () => {
    for (const state of ["not_connected", "setting_up", "no_products"] as const) {
      const d = { state, products: [], invoices: [], blocked: null, email: "m@example.com" };
      expect(panel(d)).toMatch(/Ask your owner|Your owner is finishing/);
      expect(panel(d)).not.toContain("Send an invoice");
      expect(panel(d, true)).toContain('href="/app/settings?tab=payments"');
    }
  });
  it("empty state has one primary action", () => {
    const h = panel({ state: "ready", products: [product], invoices: [], blocked: null, email: "m@example.com" });
    expect(h).toContain("No invoices yet");
    expect(h.match(/btn sm lime/g)).toHaveLength(1);
  });
  it("lists invoices with status, pay link, view and void; paid ones can't be voided", () => {
    const h = panel({ state: "ready", products: [product], invoices: [inv(), inv({ id: "i2", status: "paid", statusLabel: "Paid", payUrl: null, pdfUrl: "https://x.test/a.pdf", canVoid: false })], blocked: null, email: null });
    expect(h).toContain("Copy pay link");
    expect(h.match(/>Void</g)).toHaveLength(1);
    expect(h).toContain('class="tag ok">Paid');
    expect(h).toContain('rel="noopener noreferrer"');
  });
  it("an opted-out person can't be invoiced", () => {
    const h = panel({ state: "ready", products: [product], invoices: [], blocked: "Maria Lopez asked not to be contacted, so invoices can’t be sent.", email: null });
    expect(h).toContain("asked not to be contacted");
    expect(h).not.toContain("Send an invoice");
  });
  it("never names the payment provider to a salesperson", () => {
    for (const state of ["ready", "not_connected", "setting_up", "no_products"] as const) {
      expect(panel({ state, products: [product], invoices: [], blocked: null, email: null })).not.toMatch(/stripe/i);
    }
  });
});

const view = (o: Partial<NonNullable<PaymentsView>> = {}): PaymentsView => ({ available: true, account: null, products: [], month: [], returned: false, ...o });
const tab = (d: PaymentsView) => renderToStaticMarkup(<PaymentsTab data={d} />);

describe("owner's Payments tab", () => {
  it("error state", () => { expect(tab(null)).toContain("We couldn’t load your payments."); });
  it("not connected shows red and the Connect Stripe button; empty products invite adding one", () => {
    const h = tab(view());
    expect(h).toContain('class="tag alert">Not connected');
    expect(h).toContain("Connect Stripe");
    expect(h).toContain("No products yet");
  });
  it("turns green when ready, and amber with what's missing when Stripe needs details", () => {
    const ready = tab(view({ account: { status: "ready", displayName: "Sunrise Dental", requirementsDue: 0 } }));
    expect(ready).toContain('class="tag ok">Connected · ready to take payments');
    expect(ready).not.toContain("Connect Stripe");
    const amber = tab(view({ account: { status: "restricted", displayName: "", requirementsDue: 2 } }));
    expect(amber).toContain("Stripe needs more details");
    expect(amber).toContain("2 details for Stripe to check");
    expect(amber).toContain("Continue setup in Stripe");
  });
  it("can't connect while the platform hasn't switched payments on", () => {
    const h = tab(view({ available: false }));
    expect(h).toContain("aren’t switched on for Prove and Launch yet");
    expect(h).toMatch(/<button[^>]*disabled=""[^>]*>Connect Stripe/);
  });
  it("lists products and archived ones, and this month's invoices by person", () => {
    const h = tab(view({ products: [{ id: "p1", name: "Website audit", description: "", amount: 499, currency: "usd", price: "$499.00", active: true },
      { id: "p2", name: "Old plan", description: "", amount: 10, currency: "usd", price: "$10.00", active: false }], month: [{ name: "Sam Rep", sent: 3, paid: "$499.00", open: "$150.00" }] }));
    expect(h).toContain("Website audit");
    expect(h).toContain("Archived (1)");
    expect(h).toContain("3 sent · $499.00 paid · $150.00 waiting");
  });
});
