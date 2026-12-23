/**
 * Shared rule 3 (finding S-025): code that is about to spend credits checks the balance with spendableBalance(), which
 * takes the business's spend lock. A plain balance() lets two charges at the same moment both pass and overspend. The
 * rule was written down but nothing held it: the 23 Dec 2026 review found ten charges still using balance().
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(__dirname, "../..");
/** Files that may read the plain balance: they show it, or gate something without charging for it. */
const READ_ONLY: Record<string, string> = {
  "platform/admin/commands/common.ts": "the console's before and after figures",
  "platform/billing/ledger.ts": "where it is defined",
  "platform/business/overview.ts": "the owner's screens",
  "platform/integrations/telephony.ts": "stops a call starting with no credits; the call is charged when it ends",
  "products/messaging/messaging/resellers.ts": "the reseller's page",
  "products/messaging/messaging/wallet.ts": "the wallet page",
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
  it("uses spendableBalance everywhere except the listed read-only places", () => {
    const found = ["platform", "products", "app"].flatMap((d) => [...files(join(ROOT, d))]).filter((f) => /\bLedger\.balance\(/.test(readFileSync(f, "utf8"))).map((f) => relative(ROOT, f));
    expect(found.filter((f) => !(f in READ_ONLY))).toEqual([]);
  });
});
