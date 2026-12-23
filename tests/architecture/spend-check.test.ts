/**
 * Shared rule 3 (finding S-025): code that is about to spend credits checks the balance with spendableBalance(), which
 * takes the business's spend lock. A plain balance() lets two charges at the same moment both pass and overspend. The
 * rule was written down but nothing held it: the 23 Dec 2026 review found ten charges still using balance().
 * Three still do, on purpose: they call a provider before they charge, and the lock must never be held through that.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(__dirname, "../..");
/** How many plain balance() reads each file may have, and why: they show it, or can't hold a lock where they stand. */
const ALLOWED: Record<string, [number, string]> = {
  "platform/admin/commands/common.ts": [1, "the console's before and after figures"],
  "platform/business/overview.ts": [4, "the owner's screens"],
  "platform/integrations/numbers.ts": [1, "buying a number: provider call before the charge (S-433)"],
  "platform/integrations/telephony.ts": [1, "stops a call starting with no credits; the call is charged when it ends"],
  "platform/integrations/texting.ts": [2, "sending a text and registering: provider call before the charge (S-433)"],
  "products/messaging/messaging/resellers.ts": [1, "the reseller's page"],
  "products/messaging/messaging/wallet.ts": [1, "the wallet page"],
};
function* files(dir: string): Generator<string> {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (n === "tests" || n === "node_modules") continue;
    if (statSync(p).isDirectory()) yield* files(p);
    else if (/\.tsx?$/.test(n)) yield p;
  }
}

describe("checking credits before spending", () => {
  it("uses spendableBalance everywhere except the listed places", () => {
    const found = Object.fromEntries(["platform", "products", "app"].flatMap((d) => [...files(join(ROOT, d))])
      .map((f) => [relative(ROOT, f), (readFileSync(f, "utf8").match(/\bLedger\.balance\(/g) ?? []).length] as const).filter(([, n]) => n > 0));
    expect(found).toEqual(Object.fromEntries(Object.entries(ALLOWED).map(([f, [n]]) => [f, n])));
  });
});
