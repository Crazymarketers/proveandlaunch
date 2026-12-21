/**
 * Bills that pay nobody, for demo mode and tests. Outcomes come from the account number's last four digits so a test
 * can expect them: 0000 refused, 1111 still in progress until checked, 2222 unclear (the call fails mid-way, but the
 * purchase went through), 9999 an unknown meter or smartcard. Electricity gets a made-up 20-digit token.
 */
import { createHash } from "node:crypto";
import type { BillPurchase, BillState, BillsProvider } from "../ports";
import { ProviderError } from "../errors";

const bought = new Map<string, { p: BillPurchase; state: BillState }>();
/** Tests read what the demo was asked to buy. */
export const mockBills = bought;

const tokenFor = (ref: string) => createHash("sha256").update(ref).digest("hex").replace(/[a-f]/g, (c) => String(c.charCodeAt(0) % 10)).slice(0, 20);

/** The demo bills adapter: purchases kept in memory. */
export const mockBillsProvider: BillsProvider = {
  async verifyAccount(a) {
    if (a.account.endsWith("9999")) throw new ProviderError("bad_request", "Demo: unknown account");
    return { value: { customerName: a.kind === "electricity" || a.kind === "tv" ? "Demo Customer" : null }, units: 0 };
  },
  async buy(p) {
    const seen = bought.get(p.ref);
    if (seen) return { value: seen.state, units: 0 };
    if (p.account.endsWith("0000")) throw new ProviderError("bad_request", "Demo: purchase refused");
    const pending = p.account.endsWith("1111");
    const state: BillState = { state: pending ? "pending" : "done", providerRef: "mb-" + p.ref, token: p.kind === "electricity" && !pending ? tokenFor(p.ref) : null };
    bought.set(p.ref, { p, state });
    if (p.account.endsWith("2222")) throw new ProviderError("timeout", "Demo: no answer");
    return { value: state, units: 0 };
  },
  async checkOrder(ref) {
    const b = bought.get(ref);
    if (!b) return { value: { state: "not_found", providerRef: null, token: null }, units: 0 };
    // A pending purchase completes the first time it is checked.
    if (b.state.state === "pending") b.state = { state: "done", providerRef: b.state.providerRef, token: b.p.kind === "electricity" ? tokenFor(ref) : null };
    return { value: b.state, units: 0 };
  },
  async sync() { return { balance: null, balanceLabel: "Demo: nothing is bought", rateLimitPct: null }; },
};
