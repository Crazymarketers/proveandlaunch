import { expect, test } from "@playwright/test";
import { TENANT_ROLES, type TenantRole } from "../modules/identity/permissions";
import { signInAs } from "./helpers/auth";

// Task 2: extended roles. Who gets into the sales app is decided on the server; this checks it end to end.
const SALES: TenantRole[] = ["owner", "co_admin_sales", "sales_manager", "sales_rep"];

test.describe("sales app access by role", () => {
  for (const role of TENANT_ROLES) {
    const allowed = SALES.includes(role);
    test(`${role} ${allowed ? "opens" : "is turned away from"} the sales app`, async ({ page }, info) => {
      await signInAs(page, role);
      await page.goto("/sales");
      if (allowed) {
        await expect(page.getByRole("heading", { name: /only the sales team/i })).toHaveCount(0);
        await expect(page.locator("main")).toBeVisible();
      } else {
        await expect(page.getByRole("heading", { name: /only the sales team and the owner/i })).toBeVisible();
        await expect(page.getByRole("link", { name: /back to your dashboard/i })).toBeVisible();
      }
      await page.screenshot({ path: `docs/screens/autopilot/task02-sales-${role}-${info.project.name}.png`, fullPage: true });
    });
  }
});

test("a specialist can sign in on the staff page but has no console yet", async ({ page }) => {
  await signInAs(page, "specialist");
  const res = await page.goto("/console");
  expect(res?.status()).not.toBe(500);
  await expect(page.getByText(/overview|businesses/i).first()).toHaveCount(0);
});

test("the owner sees the new role labels on the team page", async ({ page }, info) => {
  await signInAs(page, "owner");
  await page.goto("/app/team");
  await expect(page.getByText("Sales manager").first()).toBeVisible();
  await expect(page.getByText("Co-admin · Marketing").first()).toBeVisible();
  await page.screenshot({ path: `docs/screens/autopilot/task02-team-owner-${info.project.name}.png`, fullPage: true });
  await page.getByRole("link", { name: "E2E sales manager", exact: true }).click();
  await expect(page.getByText(/every salesperson.s leads/i)).toBeVisible();
  await expect(page.getByText(/nobody can change their own role/i)).toBeVisible();
});
