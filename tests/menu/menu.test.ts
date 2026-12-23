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
import { pathAllowed, type Products } from "@/platform/identity/entitlements";
import { partPathAllowed } from "@/platform/identity/parts";
import { BUSINESS_ROLES, STAFF_ROLE_PERMS, type Actor, type BusinessRole } from "@/platform/identity/permissions";

const ALL: Products = { prove: true, launch: true, run: true, sms: true };
const who = (role: BusinessRole, products: Products = ALL, services: Actor["services"] = null): Actor => ({ userId: "u", tenantId: "t", role, products, services });
const staff = (staffPerms: string[] | null = null): Actor => ({ userId: "s", tenantId: null, role: "super_admin", staffPerms });
const names = (m: MenuSection[]) => m.map((s) => s.label);
const hrefs = (m: MenuSection[]) => m.flatMap((s) => [...(s.href ? [s.href] : []), ...s.items.map((i) => i.href)]);
const section = (m: MenuSection[], key: string) => m.find((s) => s.key === key)!;
const keys = (m: MenuSection[]) => m.flatMap((s) => [...s.items, ...(s.soon ?? [])].map((i) => i.key));
const pageFile = (href: string) => `app${href.split("?")[0]}/page.tsx`;
const on = (m: MenuSection[], path: string, search = "") => { const p = placeIn(m, path, search); return [p.section?.label, p.item?.label]; };

describe("the business menu", () => {
  it("gives the owner the five products, then the business", () => {
    const m = businessMenu(who("owner"));
    expect(names(m)).toEqual(["Dashboard", "Prove", "Launch", "Run", "Messaging", "Voice", "Business"]);
    expect(m.map((s) => s.heading)).toEqual([undefined, "Products", "Products", "Products", "Products", "Products", "Your business"]);
    expect(section(m, "launch").sub).toBe("Sales and marketing");
    expect([...new Set(section(m, "launch").items.map((i) => i.group))]).toEqual(["Prospects", "Sales", "Automation", "Marketing", "Sales team"]);
  });

  it("gives each role only its own products", () => {
    const seen = Object.fromEntries(BUSINESS_ROLES.map((r) => [r, businessMenu(who(r)).map((s) => `${s.label}: ${s.sub}`)]));
    const msg = "Messaging: SMS, voice SMS, email";
    expect(seen).toMatchObject({
      sales: ["Launch: Sales", msg], sales_manager: ["Launch: Sales", msg], co_admin_sales: ["Launch: Sales", msg],
      marketing_lead: ["Prove: Research", "Launch: Marketing", msg], marketing_member: ["Prove: Research", "Launch: Marketing", msg],
      research: ["Prove: Research", msg], co_admin_research: ["Prove: Research", msg], front_desk: [msg],
    });
  });

  it("leaves out what a level above switched off, and shows an unreleased part as coming (decision 0007)", () => {
    const off = businessMenu({ ...who("owner"), partsOff: ["launch.sales.inbox", "messaging"] });
    expect(hrefs(off)).not.toContain("/sales/inbox");
    expect(hrefs(off)).not.toContain("/sms/voice");
    // Whatever is still listed really opens: support and the wallet, which belong to no part.
    for (const h of hrefs(off)) expect(partPathAllowed(["launch.sales.inbox", "messaging"], h), h).toBe(true);
    expect(hrefs(off)).toContain("/app/billing");
    const soon = businessMenu({ ...who("owner"), partsOff: ["prove.compare"], partsSoon: ["prove.compare"] });
    expect(hrefs(soon)).not.toContain("/marketing/research/compare");
    expect(section(soon, "prove").soon!.map((i) => i.label)).toContain("Compare results");
  });

  it("shows a salesperson Autopilot beside their other sales work", () => {
    expect(section(businessMenu(who("sales")), "launch").items.find((i) => i.key === "launch.autopilot")).toMatchObject({ href: "/sales/autopilot", group: "Sales" });
  });

  it("shows one person all their jobs in one menu", () => {
    const m = businessMenu({ ...who("front_desk"), jobs: ["front_desk", "sales", "research"] });
    expect(names(m)).toEqual(["Prove", "Launch", "Messaging"]);
    expect(hrefs(m)).toEqual(expect.arrayContaining(["/sales/pipeline", "/marketing/research"]));
  });

  it("marks what isn't built as coming, without a link, and only for the owner", () => {
    const m = businessMenu(who("owner"));
    expect(section(m, "voice").href).toBeUndefined();
    expect(section(m, "voice").items).toEqual([]);
    expect(section(m, "voice").soon!.map((i) => i.label)).toContain("Phone menus");
    expect(section(m, "run").soon!.map((i) => i.label)).toEqual(["Lawrence · Dental", "Mason · Home services", "Olivia · Property", "Ava · E-commerce", "Grace · Legal", "Nora · Medical", "Hiring pack"]);
    for (const s of m) for (const i of s.soon ?? []) expect(i).not.toHaveProperty("href");
    for (const r of BUSINESS_ROLES.filter((x) => x !== "owner")) expect(businessMenu(who(r)).flatMap((s) => s.soon ?? []), r).toEqual([]);
  });

  it("names the agents as the platform does", () => {
    const seeded = readFileSync("shared/db/migrations/0069_agents_core.sql", "utf8");
    for (const { label } of section(businessMenu(who("owner")), "run").soon!.slice(0, 6)) {
      const [name, industry] = label.split(" · ");
      expect(seeded, label).toMatch(new RegExp(`\\('${industry}[^']*', '${name}'\\)`));
    }
  });

  it("gives every entry its own lasting key, starting with a section's key", () => {
    for (const m of [businessMenu(who("owner"), { reseller: true }), consoleMenu(staff())]) {
      const all = keys(m), sections = m.map((s) => s.key);
      expect(new Set(all).size).toBe(all.length);
      for (const k of all) { expect(k).toMatch(/^[a-z]+(\.[a-z_]+)+$/); expect(sections).toContain(k.split(".")[0]); }
    }
  });

  it("drops a product the business doesn't have and a service the owner switched off", () => {
    expect(names(businessMenu(who("owner", { prove: false, launch: true, run: false, sms: false })))).toEqual(["Dashboard", "Launch", "Voice", "Business"]);
    expect(names(businessMenu(who("marketing_lead", ALL, ["marketing"])))).toEqual(["Launch"]);
    expect(names(businessMenu(who("sales", ALL, ["sales"])))).toEqual(["Launch"]);
  });

  it("keeps marketing pages under Prove for a business that has Prove but not Launch", () => {
    const m = businessMenu(who("owner", { prove: true, launch: false, run: false, sms: false }));
    expect(names(m)).toEqual(["Dashboard", "Prove", "Voice", "Business"]);
    expect(on(m, "/marketing/campaigns")).toEqual(["Prove", "Campaigns"]);
    expect(on(m, "/marketing/account")).toEqual(["Prove", undefined]);
  });

  it("keeps Learning for someone with Marketing but not Research, and never lists it twice", () => {
    const learning = (m: MenuSection[]) => m.flatMap((s) => s.items.filter((i) => i.label === "Learning").map(() => s.label));
    expect(learning(businessMenu(who("marketing_lead", ALL, ["marketing"])))).toEqual(["Launch"]);
    expect(learning(businessMenu(who("marketing_lead")))).toEqual(["Prove"]);
  });

  it("shows a Run-only business its agents, Settings and Billing", () => {
    const m = businessMenu(who("owner", { prove: false, launch: false, run: true, sms: false }));
    expect(names(m)).toEqual(["Run", "Voice", "Business"]);
    expect(m[0].items.map((i) => i.label)).toEqual(["Today", "Results", "Agents", "Agent approvals", "Specialist"]);
    expect(m[2].items.map((i) => i.label)).toEqual(["Billing", "Settings"]);
  });

  it("uses plain words instead of our product names in a branded app", () => {
    expect(names(businessMenu(who("owner"), { branded: true }))).toEqual(["Dashboard", "Research", "Sales and marketing", "AI agents", "Messaging", "Call center", "Business"]);
  });

  it("puts SMS, voice SMS and email under Messaging, and hides what this person or business can't use", () => {
    const items = (a: Actor, x = {}) => section(businessMenu(a, x), "messaging").items.map((i) => i.label);
    expect(items(who("owner"))).toEqual(expect.arrayContaining(["Send SMS", "Voice SMS", "Email newsletters", "USSD menus", "Wallet", "Allowances", "Airtime & bills", "Account"]));
    expect(items(who("owner"))).not.toContain("Customers");
    expect(items(who("owner"), { reseller: true })).toContain("Customers");
    expect(items(who("owner"), { smsOff: ["address_book", "bills", "ussd"] }).filter((l) => ["Address book", "Airtime & bills", "USSD menus"].includes(l))).toEqual([]);
    for (const l of ["Allowances", "Airtime & bills", "Account", "USSD menus"]) expect(items(who("sales")), l).not.toContain(l);
  });

  it("keeps the entries of a fold together, so no heading shows twice", () => {
    for (const r of BUSINESS_ROLES) for (const s of businessMenu(who(r), { reseller: true })) {
      const g = s.items.map((i) => i.group).filter((x, i, all) => x && x !== all[i - 1]);
      expect(new Set(g).size, `${r} ${s.key}`).toBe(g.length);
    }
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
    expect(on(m, "/app/sales")).toEqual(["Launch", "Team sales"]);
    expect(on(m, "/app/sales/setup/outcomes")).toEqual(["Launch", "Sales setup"]);
    expect(on(m, "/sales/leads/1")).toEqual(["Launch", "Pipeline"]);
    expect(on(m, "/sales/pipeline", "view=follow")).toEqual(["Launch", "Follow-ups"]);
    expect(on(m, "/sales/pipeline", "view=board")).toEqual(["Launch", "Pipeline"]);
    expect(on(m, "/marketing")).toEqual(["Launch", "Marketing overview"]);
    expect(on(m, "/marketing/experiments/1/results")).toEqual(["Prove", "Experiments"]);
    expect(on(m, "/marketing/account")).toEqual(["Launch", undefined]);
    expect(on(m, "/marketing/experiments/compare")).toEqual(["Prove", "Compare results"]);
    expect(on(m, "/marketing/research/new", "model=idea")).toEqual(["Prove", "Test an idea"]);
    expect(on(m, "/marketing/research/new", "from=1")).toEqual(["Prove", "Research"]);
    expect(on(m, "/sms/voice/1")).toEqual(["Messaging", "Voice SMS"]);
    expect(on(m, "/app/team/1")).toEqual(["Business", "Team"]);
  });
});

describe("the console menu", () => {
  it("has the same five products, then the shared platform", () => {
    const m = consoleMenu(staff());
    expect(names(m)).toEqual(["Overview", "Prove", "Launch", "Run", "Messaging", "Voice", "Customers", "Plans & partners", "Safety & staff"]);
    expect(m.map((s) => s.heading).slice(5, 7)).toEqual(["Products", "Shared platform"]);
    expect(section(m, "run")).toMatchObject({ href: undefined, items: [] });
    expect(section(m, "voice").items.map((i) => i.label)).toEqual(["Voice network"]);
    // A limited staff role sees nothing it can't open, coming or not.
    expect(consoleMenu(staff(["platform.console"])).flatMap((s) => s.soon ?? [])).toEqual([]);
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
    expect(consoleMenu(staff(), 3).find((s) => s.key === "safety")!.items[0]).toMatchObject({ label: "Security alerts", count: 3 });
  });
});
