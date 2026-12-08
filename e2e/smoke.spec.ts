import { expect, test } from "@playwright/test";

test.describe("smoke", () => {
  test("the sign-in page renders with no console errors", async ({ page }) => {
    const errors: string[] = [];
    page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
    const res = await page.goto("/sign-in");
    expect(res?.status()).toBe(200);
    await expect(page.getByRole("heading").first()).toBeVisible();
    await expect(page.getByLabel(/email/i).first()).toBeVisible();
    expect(errors).toEqual([]);
  });

  test("a signed-out visitor is sent to sign-in from the console", async ({ page }) => {
    await page.goto("/console");
    await expect(page).toHaveURL(/sign-in/);
  });

  test("the page never scrolls sideways at phone width", async ({ page }) => {
    await page.goto("/sign-in");
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);
  });
});
