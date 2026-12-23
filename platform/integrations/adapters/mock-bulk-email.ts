/**
 * Bulk email that reaches nobody, for demo mode and tests. An address whose local part ends in "+fail" is refused,
 * so a test can expect a failure. Nothing is sent.
 */
import type { BulkEmail, BulkEmailProvider } from "../ports";
import { ProviderError } from "../errors";

const sent = new Map<string, BulkEmail>();
/** Tests read what the demo was asked to send. */
export const mockBulkEmails = sent;

/** The demo bulk email adapter: emails kept in memory. */
export const mockBulkEmail: BulkEmailProvider = {
  async sendEmail(email) {
    if (/\+fail@/.test(email.to)) throw new ProviderError("bad_request", "Demo: this address refuses email");
    const providerRef = "me-" + email.ref;
    if (!sent.has(providerRef)) sent.set(providerRef, email);
    return { value: { providerRef }, units: 0 };
  },
  async sync() { return { balance: null, balanceLabel: "Demo: no email is sent", rateLimitPct: null }; },
};
