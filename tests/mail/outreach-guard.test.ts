import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { getAdapter, resolve, supports } from "@/platform/integrations/catalog";
import { OPERATIONS, type Port } from "@/platform/integrations/ports";
import { invoke } from "@/platform/integrations/call";
import { withTenant } from "@/shared/db/tenant";
import { makeTenant, makeUser } from "../helpers/fixtures";

/**
 * Platform email is never a sales channel. The email provider offers no contract (so routing, the console or a crafted
 * call can't pick it for outreach), templates are a closed set, and only the account, admin and billing modules may
 * send platform email at all.
 */
const ROOT = join(__dirname, "../..");
const PORTS = Object.keys(OPERATIONS) as Port[];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (f === "node_modules" || f === "tests" || f.startsWith(".")) return [];   // tests may call the mailer directly
    return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx)$/.test(p) ? [p] : [];
  });
}

describe("the email provider can't be used for outreach", () => {
  beforeAll(() => { process.env.RESEND_ADAPTER = "live"; });
  afterAll(() => { delete process.env.RESEND_ADAPTER; });

  it("offers no contract at all, even when switched on", () => {
    const def = getAdapter("Resend")!;
    expect(def).toBeTruthy();
    expect(Object.keys(def.ports)).toEqual([]);
    expect(def.mail).toBeTypeOf("function");
    for (const port of PORTS) {
      expect(resolve(port, "Resend")).toBeNull();
      for (const op of OPERATIONS[port]) expect(supports("Resend", port, op)).toBe(false);
    }
  });

  it("is skipped even when a call names it directly", async () => {
    const t = await makeTenant();
    const u = await makeUser(t, "sales");
    const r = await withTenant({ tenantId: t, userId: u, role: "sales" }, (q) => invoke(q, "outreach", "listSequences", [], { only: "Resend" }));
    expect(r.providerKey).not.toBe("Resend");
  });
});

describe("only account, admin and billing code sends platform email", () => {
  // products/messaging/messaging/report-mail.ts sends only the fixed "your scheduled SMS report is ready" link to the person who
  // asked for it (template sms_report_ready, no free text), an account notice, not outreach (0100, S-293).
  const ALLOWED = new Set(["platform/identity", "platform/admin", "platform/billing", "platform/integrations/mail.ts", "platform/integrations/catalog.ts", "products/messaging/messaging/report-mail.ts"]);
  const MAILER = /from\s+["']@\/shared\/mail\/(mailer|templates)["']|import\(["']@\/shared\/mail\//g;
  const allowed = (rel: string) => [...ALLOWED].some((a) => rel === a || rel.startsWith(a + "/"));

  it("no sales, AI, research or app code imports the mailer", () => {
    const bad: string[] = [];
    for (const dir of ["app", "products", "platform", "components"])
      for (const f of files(join(ROOT, dir))) {
        const rel = relative(ROOT, f);
        if (readFileSync(f, "utf8").match(MAILER) && !allowed(rel)) bad.push(rel);
      }
    expect(bad).toEqual([]);
  });

  it("nothing outside the integrations module touches the email adapter", () => {
    const bad = ["app", "products", "platform", "components", "shared"].flatMap((d) => files(join(ROOT, d)))
      .filter((f) => !f.includes(join("platform", "integrations")) && /adapters\/resend/.test(readFileSync(f, "utf8"))).map((f) => relative(ROOT, f));
    expect(bad).toEqual([]);
  });
});
