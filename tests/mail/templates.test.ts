import { describe, it, expect } from "vitest";
import { TEMPLATES, render, type TemplateKey } from "@/shared/mail/templates";

/**
 * Platform email is a closed set of templates: account and billing messages only, never free text. Every value is
 * escaped, the design tokens are used, and no provider name reaches the person.
 */
const samples: { [K in TemplateKey]: Parameters<typeof render<K>>[1] } = {
  signup_code: { code: "123456", minutes: 10 },
  account_exists: { signInUrl: "https://app.example.com/sign-in", resetUrl: "https://app.example.com/sign-in" },
  invite: { inviter: "Ada", business: "Acme Dental", url: "https://app.example.com/invite/tok", days: 7 },
  password_reset: { url: "https://app.example.com/reset/tok", minutes: 30, why: "forgot" },
  password_changed: { url: "https://app.example.com/login" },
  two_step_off: { url: "https://app.example.com/sign-in", stillRequired: true },
  security_alert: { severity: "high", kind: "alert", title: "Unusual sign-in", business: "Acme Dental", url: "https://app.example.com/console/security/1" },
  billing_receipt: { business: "Acme Dental", amountCents: 12900, currency: "usd", number: "INV-0001", paidAt: new Date("2026-12-04T10:00:00Z"), url: "https://invoice.stripe.com/i/abc" },
  sms_report_ready: { business: "Acme Dental", every: "day", format: "xlsx", url: "https://app.example.com/sms/reports/export?format=xlsx" },
};

describe("platform email templates", () => {
  it("are exactly the account, security and billing messages", () => {
    expect(Object.keys(TEMPLATES).sort()).toEqual(["account_exists", "billing_receipt", "invite", "password_changed", "password_reset", "security_alert", "signup_code", "sms_report_ready", "two_step_off"]);
  });

  for (const key of Object.keys(samples) as TemplateKey[]) {
    it(`${key}: subject, text and html in the design, with no provider name`, () => {
      const m = render(key, samples[key] as never);
      expect(m.subject.length).toBeGreaterThan(5);
      expect(m.subject).not.toMatch(/[\r\n]/);
      expect(m.text.length).toBeGreaterThan(10);
      expect(m.html).toContain("PROVEANDLAUNCH");
      expect(m.html).toContain("#D5F500");
      expect(m.html).toContain("#111111");
      expect(m.html).toContain("#F8F7F4");
      expect(m.html).toMatch(/<html lang="en">/);
      for (const name of ["Resend", "Stripe", "Saleshandy", "Telnyx", "Apollo"]) {
        expect(m.html).not.toContain(name);
        expect(m.text).not.toContain(name);
      }
    });
  }

  it("escapes every value in the html and keeps the subject on one line", () => {
    const m = render("invite", { inviter: "<script>x</script>", business: "A & B\r\nBcc: evil@x.com", url: "https://app.example.com/invite/t", days: 7 });
    expect(m.html).not.toContain("<script>");
    expect(m.html).toContain("&lt;script&gt;");
    expect(m.html).toContain("A &amp; B");
    expect(m.subject).not.toMatch(/[\r\n]/);
  });

  it("refuses a link that isn't https (or local http in development)", () => {
    expect(() => render("password_reset", { url: "javascript:alert(1)", minutes: 30, why: "forgot" })).toThrow();
    expect(() => render("invite", { inviter: "A", business: "B", url: "ftp://x/y", days: 7 })).toThrow();
    expect(() => render("password_reset", { url: "http://localhost:3000/reset/t", minutes: 30, why: "forgot" })).not.toThrow();
  });

  it("puts the code in the subject and body of a sign-up code, and the link in a reset", () => {
    expect(render("signup_code", { code: "654321", minutes: 10 }).subject).toContain("654321");
    const r = render("password_reset", { url: "https://app.example.com/reset/abc", minutes: 30, why: "access_reset" });
    expect(r.text).toContain("https://app.example.com/reset/abc");
    expect(r.html).toContain('href="https://app.example.com/reset/abc"');
    expect(r.subject).toBe("Your Prove and Launch access was reset");
  });

  it("formats a receipt amount in its currency", () => {
    const m = render("billing_receipt", samples.billing_receipt);
    expect(m.text).toContain("$129.00");
    expect(m.subject).toContain("$129.00");
  });

  it("refuses an unknown template", () => {
    expect(() => render("sales_email" as TemplateKey, {} as never)).toThrow(/Unknown email template/);
  });
});
