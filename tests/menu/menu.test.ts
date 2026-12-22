/**
 * The side menus (components/menu): each product has its own section, people see only what they may open, every page of
 * the app can be reached from a menu, and the entry for the current page is the one that lights up.
 */
import { existsSync, readFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { businessMenu } from "@/components/menu/business-menu";
import { consoleMenu, consolePages, MESSAGING_GROUPS } from "@/components/menu/console-menu";
import { placeIn, type MenuSection } from "@/components/menu/types";
import { pathAllowed, type Products } from "@/modules/identity/entitlements";
import { BUSINESS_ROLES, STAFF_ROLE_PERMS, type Actor, type BusinessRole } from "@/modules/identity/permissions";

const ALL: Products = { prove: true, launch: true, run: true, sms: true };
const who = (role: BusinessRole, products: Products = ALL, services: Actor["services"] = null): Actor => ({ userId: "u", tenantId: "t", role, products, services });
const staff = (staffPerms: string[] | null = null): Actor => ({ userId: "s", tenantId: null, role: "super_admin", staffPerms });
const names = (m: MenuSection[]) => m.map((s) => s.label);
const hrefs = (m: MenuSection[]) => m.flatMap((s) => [s.href, ...s.items.map((i) => i.href)]);
const pageFile = (href: string) => `app${href.split("?")[0]}/page.tsx`;
const on = (m: MenuSection[], path: string, view: string | null = null) => { const p = placeIn(m, path, view); return [p.section?.label, p.item?.label]; };

describe("the business menu", () => {
  it("gives the owner one section per product, in one order", () => {
    expect(names(businessMenu(who("owner")))).toEqual(["Dashboard", "Sales", "Marketing", "Research", "Messaging", "AI agents", "Business"]);
  });

  it("gives each role only its own products", () => {
    const seen = Object.fromEntries(BUSINESS_ROLES.map((r) => [r, names(businessMenu(who(r)))]));
    expect(seen).toMatchObject({
      sales: ["Sales", "Messaging"], sales_manager: ["Sales", "Messaging"], co_admin_sales: ["Sales", "Messaging"],
      marketing_lead: ["Marketing", "Research", "Messaging"], marketing_member: ["Marketing", "Research", "Messaging"],
      research: ["Research", "Messaging"], co_admin_research: ["Research", "Messaging"], front_desk: ["Messaging"],
    });
  });

  it("drops a product the business doesn't have and a service the owner switched off", () => {
    expect(names(businessMenu(who("owner", { prove: false, launch: true, run: false, sms: false })))).toEqual(["Dashboard", "Sales", "Business"]);
    expect(names(businessMenu(who("marketing_lead", ALL, ["marketing"])))).toEqual(["Marketing"]);
    expect(names(businessMenu(who("sales", ALL, ["sales"])))).toEqual(["Sales"]);
  });

  it("keeps Learning for someone with Marketing but not Research, and never lists it twice", () => {
    const learning = (m: MenuSection[]) => m.flatMap((s) => s.items.filter((i) => i.label === "Learning").map(() => s.label));
    expect(learning(businessMenu(who("marketing_lead", ALL, ["marketing"])))).toEqual(["Marketing"]);
    expect(learning(businessMenu(who("marketing_lead")))).toEqual(["Research"]);
  });

  it("shows a Run-only business its agents, Settings and Billing", () => {
    const m = businessMenu(who("owner", { prove: false, launch: false, run: true, sms: false }));
    expect(names(m)).toEqual(["AI agents", "Business"]);
    expect(m[0].items.map((i) => i.label)).toEqual(["Today", "Results", "Agents", "Approvals", "Specialist"]);
    expect(m[1].items.map((i) => i.label)).toEqual(["Billing", "Settings"]);
  });

  it("puts SMS, voice SMS and email under Messaging, and hides what this person or business can't use", () => {
    const items = (a: Actor, x = {}) => businessMenu(a, x).find((s) => s.key === "messaging")!.items.map((i) => i.label);
    expect(items(who("owner"))).toEqual(expect.arrayContaining(["Send SMS", "Voice SMS", "Email newsletters", "USSD menus", "Wallet", "Allowances", "Airtime & bills", "Account"]));
    expect(items(who("owner"))).not.toContain("Customers");
    expect(items(who("owner"), { reseller: true })).toContain("Customers");
    expect(items(who("owner"), { smsOff: ["address_book", "bills", "ussd"] }).filter((l) => ["Address book", "Airtime & bills", "USSD menus"].includes(l))).toEqual([]);
    for (const l of ["Allowances", "Airtime & bills", "Account", "USSD menus"]) expect(items(who("sales")), l).not.toContain(l);
  });

  it("links only to pages that exist and that the business's products open", () => {
    const sets: Products[] = [ALL, { prove: true, launch: false, run: false, sms: false }, { prove: false, launch: true, run: false, sms: true }, { prove: false, launch: false, run: true, sms: true }];
    for (const p of sets) for (const r of BUSINESS_ROLES) for (const h of hrefs(businessMenu(who(r, p), { reseller: true }))) {
      expect(existsSync(pageFile(h)), h).toBe(true);
      expect(pathAllowed(p, h), `${r} ${h}`).toBe(true);
    }
  });

  it("never sends anyone but the owner to an owner page", () => {
    for (const r of BUSINESS_ROLES.filter((x) => x !== "owner")) expect(hrefs(businessMenu(who(r))).filter((h) => h.startsWith("/app")), r).toEqual([]);
  });

  it("lights up one entry, the closest one", () => {
    const m = businessMenu(who("owner"));
    expect(on(m, "/app")).toEqual(["Dashboard", undefined]);
    expect(on(m, "/app/sales")).toEqual(["Sales", "Team sales"]);
    expect(on(m, "/app/sales/setup/outcomes")).toEqual(["Sales", "Sales setup"]);
    expect(on(m, "/sales/leads/1")).toEqual(["Sales", "Pipeline"]);
    expect(on(m, "/sales/pipeline", "follow")).toEqual(["Sales", "Follow-ups"]);
    expect(on(m, "/sales/pipeline", "board")).toEqual(["Sales", "Pipeline"]);
    expect(on(m, "/marketing")).toEqual(["Marketing", "Overview"]);
    expect(on(m, "/marketing/experiments/1/results")).toEqual(["Research", "Experiments"]);
    expect(on(m, "/marketing/account")).toEqual(["Marketing", undefined]);
    expect(on(m, "/sms/voice/1")).toEqual(["Messaging", "Voice SMS"]);
    expect(on(m, "/app/team/1")).toEqual(["Business", "Team"]);
  });
});

describe("the console menu", () => {
  it("has seven areas, with messaging as five groups instead of 22 tabs", () => {
    const m = consoleMenu(staff());
    expect(names(m)).toEqual(["Overview", "Customers", "Products & pricing", "Research", "Messaging", "Voice", "Platform"]);
    expect(m.find((s) => s.key === "messaging")!.items.map((i) => i.label)).toEqual(["Live traffic", "Partners & routes", "Senders & rules", "Voice, email & more", "Customers & credits"]);
  });

  it("reaches every console page, from the menu or a messaging tab", () => {
    const pages = execSync("find app/console -name page.tsx").toString().trim().split("\n").map((f) => f.replace(/^app/, "").replace(/\/page\.tsx$/, ""));
    const m = consoleMenu(staff());
    for (const p of pages) expect(placeIn(m, p).section, p).not.toBeNull();
    const tabs: string[] = MESSAGING_GROUPS.flatMap((g) => g.tabs.map((t) => t[1]));
    expect(pages.filter((p) => p.startsWith("/console/sms") && !p.includes("[")).sort()).toEqual([...tabs].sort());
    for (const g of MESSAGING_GROUPS) for (const t of g.tabs) expect(on(m, t[1]), t[1]).toEqual(["Messaging", g.label]);
  });

  it("asks for the same permission as the page it links to", () => {
    // Each staff permission alone: every page offered must be one whose own check names a permission this person has.
    for (const perm of [null, ...STAFF_ROLE_PERMS]) {
      const have = perm === null ? null : ["platform.console", perm];
      for (const h of new Set([...hrefs(consoleMenu(staff(have))), ...consolePages(staff(have)).map(([, x]) => x)])) {
        expect(existsSync(pageFile(h)), h).toBe(true);
        const check = readFileSync(pageFile(h), "utf8").match(/requireActor\("([^"]+)"/)?.[1];
        expect(check, h).toBeTruthy();
        if (have) expect(have, `${perm}: ${h}`).toContain(check);
      }
    }
  });

  it("shows open alerts on the area while it is closed", () => {
    expect(consoleMenu(staff(), 3).find((s) => s.key === "platform")!.items[0]).toMatchObject({ label: "Security alerts", count: 3 });
  });
});
