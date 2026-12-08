import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, type BrowserContext, type Page } from "@playwright/test";
import { totpAt } from "../../modules/identity/totp";
import type { Role } from "../../modules/identity/permissions";

type E2EUser = { role: Role; email: string; password: string; totpSecret: string; staff: boolean };

let cache: E2EUser[] | null = null;
/** Accounts written by `npm run db:seed:e2e` (Playwright's global setup runs it). */
export function e2eUser(role: Role): E2EUser {
  cache ??= JSON.parse(readFileSync(path.join(__dirname, "..", ".auth", "users.json"), "utf8")) as E2EUser[];
  const u = cache.find((x) => x.role === role);
  if (!u) throw new Error(`No E2E account for ${role}. Run npm run db:seed:e2e.`);
  return u;
}

/** Signs in through the real form and MFA code step, as a person would. Global setup does this once per role. */
export async function signInWithForm(page: Page, role: Role): Promise<void> {
  const u = e2eUser(role);
  await page.goto(u.staff ? "/staff-sign-in" : "/sign-in");
  await page.getByLabel(/email/i).first().fill(u.email);
  await page.getByLabel(/^password$/i).fill(u.password);
  await page.getByRole("button", { name: /^sign in$/i }).click();
  const code = page.getByLabel(/code/i).first();
  await expect(code).toBeVisible();
  await code.fill(totpAt(u.totpSecret, Date.now()));
  await page.getByRole("button", { name: /^verify code$/i }).click();
  // The form confirms on the same page ("You’re in") with a link onward; staff sign-in may redirect instead.
  await expect(page.getByRole("heading", { name: /you.re in/i }).or(page.locator("body:not(:has(#c))")).first()).toBeVisible({ timeout: 15_000 });
}

/** Starts the page signed in as this role, from the session global setup saved. */
export async function signInAs(page: Page, role: Role): Promise<void> {
  const state = JSON.parse(readFileSync(path.join(__dirname, "..", ".auth", `${role}.json`), "utf8")) as { cookies: Parameters<BrowserContext["addCookies"]>[0] };
  await page.context().addCookies(state.cookies);
}
