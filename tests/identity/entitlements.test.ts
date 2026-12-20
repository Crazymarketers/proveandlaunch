import { describe, it, expect } from "vitest";
import { can, notEntitled, PERMISSIONS, type Actor } from "@/modules/identity/permissions";
import {
  APPS, DEFAULT_PRODUCTS, NO_PRODUCTS, PERMISSION_PRODUCTS, PRODUCT_INFO, PRODUCTS, assertEntitled, entitled, hasAnyProduct, isOnly, navFor, ownerHome, pathAllowed,
  pathProducts, productList, readProducts, smsHome, type Products,
} from "@/modules/identity/entitlements";
import { ForbiddenError } from "@/modules/identity/errors";
import { checkRunIntake, resultsFor, RUN_INDUSTRIES } from "@/modules/identity/run-intake";

/**
 * Product entitlements (Run Stage 1): a business has Prove (research), Launch (sales) and Run (agents) switched on in
 * any combination, and the server refuses everything that belongs to a product that is off.
 */
const T = "11111111-1111-1111-1111-111111111111";
const P = (prove: boolean, launch: boolean, run: boolean): Products => ({ prove, launch, run, sms: false });
const RUN_ONLY = P(false, false, true), LAUNCH_ONLY = P(false, true, false), PROVE_ONLY = P(true, false, false), ALL = P(true, true, true);
const owner = (products?: Products): Actor => ({ userId: "o", tenantId: T, role: "owner", products });

describe("reading the switches", () => {
  it("reads the new keys, falls back to the old ones, and treats anything else as off", () => {
    expect(readProducts({ prove: true, launch: false, run: true })).toEqual(P(true, false, true));
    expect(readProducts({ ideas: true, sales: true })).toEqual(P(true, true, false));
    expect(readProducts({ prove: "yes", launch: 1, run: null })).toEqual(NO_PRODUCTS);
    expect(readProducts(null)).toEqual(NO_PRODUCTS);
    expect(readProducts([true])).toEqual(NO_PRODUCTS);
    expect(DEFAULT_PRODUCTS).toEqual(LAUNCH_ONLY);
  });
  it("names and counts what is on", () => {
    expect(productList(P(true, false, true))).toBe("Prove, Run");
    expect(productList(NO_PRODUCTS)).toBe("None");
    expect(hasAnyProduct(NO_PRODUCTS)).toBe(false);
    expect(isOnly(RUN_ONLY, "run")).toBe(true);
    expect(isOnly(P(false, true, true), "run")).toBe(false);
  });
});

describe("permissions follow the products", () => {
  it("classifies every permission", () => {
    expect(Object.keys(PERMISSION_PRODUCTS).sort()).toEqual([...PERMISSIONS].sort());
  });

  it("refuses research and sales to a Run-only business, whatever the role allows", () => {
    for (const perm of PERMISSIONS.filter((p) => PERMISSION_PRODUCTS[p] && !PERMISSION_PRODUCTS[p]!.includes("run"))) {
      expect(can(owner(RUN_ONLY), perm, { tenantId: T }), perm).toBe(false);
    }
    expect(can(owner(RUN_ONLY), "run.workspace", { tenantId: T })).toBe(true);
    expect(can({ userId: "s", tenantId: T, role: "sales", products: RUN_ONLY }, "sales.workspace", { tenantId: T })).toBe(false);
  });

  it("opens each product's permissions only when it is on", () => {
    expect(can(owner(LAUNCH_ONLY), "sales.workspace", { tenantId: T })).toBe(true);
    expect(can(owner(LAUNCH_ONLY), "research.workspace", { tenantId: T })).toBe(false);
    expect(can(owner(LAUNCH_ONLY), "run.workspace", { tenantId: T })).toBe(false);
    expect(can(owner(PROVE_ONLY), "marketing.workspace", { tenantId: T })).toBe(true);
    expect(can(owner(PROVE_ONLY), "sales.workspace", { tenantId: T })).toBe(false);
    expect(can(owner(PROVE_ONLY), "payments.invoice", { tenantId: T })).toBe(false);
  });

  it("keeps account, team, billing and settings open for every business", () => {
    for (const perm of ["business.read_own", "business.settings", "billing.manage", "team.manage", "audit.read_own", "integrations.connect", "payments.manage"] as const) {
      for (const p of [RUN_ONLY, LAUNCH_ONLY, PROVE_ONLY]) expect(can(owner(p), perm, { tenantId: T }), perm).toBe(true);
    }
  });

  it("lets playbooks open with either Prove or Launch, but not Run alone", () => {
    expect(entitled(PROVE_ONLY, "playbooks.read")).toBe(true);
    expect(entitled(LAUNCH_ONLY, "playbooks.read")).toBe(true);
    expect(entitled(RUN_ONLY, "playbooks.read")).toBe(false);
  });

  it("never mixes up 'your role can't' with 'your business doesn't have it'", () => {
    expect(notEntitled(owner(RUN_ONLY), "sales.workspace")).toBe(true);
    expect(notEntitled({ userId: "m", tenantId: T, role: "marketing_member", products: ALL }, "sales.workspace")).toBe(false);
    expect(notEntitled(owner(ALL), "sales.workspace")).toBe(false);
    expect(notEntitled({ userId: "a", tenantId: null, role: "super_admin" }, "sales.workspace")).toBe(false);
  });

  it("answers 403 from assertEntitled and leaves platform staff to their own rules", () => {
    expect(() => assertEntitled(RUN_ONLY, "research.workspace")).toThrow(ForbiddenError);
    expect(() => assertEntitled(RUN_ONLY, "run.workspace")).not.toThrow();
    expect(can({ userId: "a", tenantId: null, role: "super_admin" }, "business.manage_all")).toBe(true);
  });
});

describe("sections of the app", () => {
  it.each([
    ["/sales", ["launch"]], ["/sales/leads/123", ["launch"]], ["/app/sales/setup/outcomes", ["launch"]], ["/api/calls/1/recording", ["launch"]],
    ["/marketing", ["prove"]], ["/marketing/research/new", ["prove"]], ["/sms", ["sms"]], ["/sms/campaigns/1", ["sms"]], ["/app/research", ["prove"]], ["/api/research/media/a/parts/1", ["prove"]],
    ["/app/today", ["run"]], ["/app/results", ["run"]], ["/app/agents", ["run"]], ["/app/approvals", ["run"]], ["/app/specialist", ["run"]],
    ["/app", null], ["/app/billing", null], ["/app/settings", null], ["/app/team/1", null], ["/console/businesses", null], ["/sign-in", null], ["/", null],
  ] as const)("%s needs %j", (path, need) => {
    expect(pathProducts(path)).toEqual(need);
  });

  it("doesn't confuse look-alike paths", () => {
    expect(pathProducts("/salesy")).toBe("unknown");
    expect(pathProducts("/app/todays")).toBe(null);
    expect(pathProducts("/app/salesforce")).toBe(null);
    expect(pathProducts("/sales?x=/marketing")).toEqual(["launch"]);
  });

  it("refuses a section the business doesn't have, and any unknown section", () => {
    expect(pathAllowed(RUN_ONLY, "/sales/pipeline")).toBe(false);
    expect(pathAllowed(RUN_ONLY, "/marketing")).toBe(false);
    expect(pathAllowed(RUN_ONLY, "/app/today")).toBe(true);
    expect(pathAllowed(RUN_ONLY, "/app/billing")).toBe(true);
    expect(pathAllowed(LAUNCH_ONLY, "/app/today")).toBe(false);
    expect(pathAllowed(ALL, "/somewhere-new")).toBe(false);
  });
});

describe("the owner's menu", () => {
  it("shows a Run-only business exactly Today, Results, Agents, Approvals, Specialist, Settings and Billing", () => {
    expect(navFor(RUN_ONLY).map((n) => n.label)).toEqual(["Today", "Results", "Agents", "Approvals", "Specialist", "Settings", "Billing"]);
    expect(ownerHome(RUN_ONLY)).toBe("/app/today");
  });
  it("shows the sections of every product a business has, and none of the others", () => {
    expect(navFor(LAUNCH_ONLY).map((n) => n.label)).toEqual(["Dashboard", "Team", "Sales", "Settings", "Billing", "Activity"]);
    expect(navFor(PROVE_ONLY).map((n) => n.label)).toEqual(["Dashboard", "Team", "Research", "Marketing", "Settings", "Billing", "Activity"]);
    expect(navFor(ALL).map((n) => n.label)).toEqual(["Dashboard", "Today", "Results", "Agents", "Approvals", "Specialist", "Team", "Sales", "Research", "Marketing", "Settings", "Billing", "Activity"]);
    expect(ownerHome(ALL)).toBe("/app");
  });
  it("only links to sections the server would open", () => {
    for (const p of [RUN_ONLY, LAUNCH_ONLY, PROVE_ONLY, ALL, P(true, false, true), P(false, true, true)]) {
      for (const n of navFor(p)) expect(pathAllowed(p, n.href), n.href).toBe(true);
    }
  });
});

describe("Run's industry and result", () => {
  it("accepts only an industry from the catalogue and one of its own results", () => {
    expect(RUN_INDUSTRIES[0].industry).toBe("Dental");
    expect(checkRunIntake({ industry: "Dental", result: resultsFor("Dental")[0] })).toEqual({});
    expect(checkRunIntake({ industry: "Dental", result: resultsFor("Legal")[0] }).result).toBeTruthy();
    expect(checkRunIntake({ industry: "Space mining", result: "x" }).industry).toBeTruthy();
    expect(checkRunIntake(null).industry).toBeTruthy();
    expect(resultsFor("nope")).toEqual([]);
  });
});

describe("every product is covered", () => {
  it("has a section and a permission for each product", () => {
    for (const k of PRODUCTS) {
      expect(Object.values(PERMISSION_PRODUCTS).some((v) => v?.includes(k)), k).toBe(true);
    }
  });
});

/**
 * SMS (2026-12-08): an add-on switch, not a fourth app. It turns texting on (the carrier registration and texts to
 * people) inside Launch now and Run later. It never counts as "a product on" by itself, and older rows without the key
 * read as off.
 */
describe("the SMS add-on", () => {
  it("reads sms as off when the key is missing or not a boolean", () => {
    expect(readProducts({ prove: false, launch: true, run: false }).sms).toBe(false);
    expect(readProducts({ prove: false, launch: true, run: false, sms: true }).sms).toBe(true);
    expect(readProducts({ prove: false, launch: true, run: false, sms: "yes" }).sms).toBe(false);
    expect(DEFAULT_PRODUCTS.sms).toBe(false);
  });
  it("never counts as the one product a business needs, but shows in the list", () => {
    expect(hasAnyProduct({ prove: false, launch: false, run: false, sms: true })).toBe(false);
    expect(productList({ prove: false, launch: true, run: false, sms: true })).toBe("Launch, SMS");
    expect(PRODUCTS).toContain("sms");
    expect(APPS).toEqual(["prove", "launch", "run"]);
  });
  it("needs a home: SMS can be on only with Launch or Run", () => {
    expect(smsHome({ prove: true, launch: false, run: false, sms: true })).toBe(false);
    expect(smsHome({ prove: false, launch: true, run: false, sms: true })).toBe(true);
    expect(smsHome({ prove: false, launch: false, run: true, sms: true })).toBe(true);
  });
  it("gates sending texts and the carrier registration on the switch", () => {
    const launch = { prove: false, launch: true, run: false };
    expect(can(owner({ ...launch, sms: false }), "texting.manage", { tenantId: T })).toBe(false);
    expect(can(owner({ ...launch, sms: true }), "texting.manage", { tenantId: T })).toBe(true);
    expect(can({ userId: "s", tenantId: T, role: "sales", products: launch }, "texting.send", { tenantId: T })).toBe(false);
    expect(can({ userId: "s", tenantId: T, role: "sales", products: { ...launch, sms: true } }, "texting.send", { tenantId: T })).toBe(true);
    // A rep never fills in the carrier registration; marketing never texts.
    expect(can({ userId: "s", tenantId: T, role: "sales", products: { ...launch, sms: true } }, "texting.manage", { tenantId: T })).toBe(false);
    expect(can({ userId: "m", tenantId: T, role: "marketing_lead", products: { ...launch, prove: true, sms: true } }, "texting.send", { tenantId: T })).toBe(false);
  });
  it("names Run in the person's words", () => {
    expect(PRODUCT_INFO.run.plain).toBe("AI agents");
    expect(PRODUCT_INFO.sms.name).toBe("SMS");
  });
});
