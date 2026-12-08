import { execFileSync } from "node:child_process";
import path from "node:path";
import { chromium, type FullConfig } from "@playwright/test";
import { ROLES } from "../modules/identity/permissions";
import { signInWithForm } from "./helpers/auth";

/**
 * Fresh E2E accounts, then one real sign-in per role (password + MFA code) saved as browser state. Signing in
 * once matters: a sign-in code can't be used twice, so repeated sign-ins inside one 30-second window would fail.
 * Against staging (E2E_BASE_URL) the accounts are seeded there separately.
 */
export default async function globalSetup(config: FullConfig) {
  if (!process.env.E2E_BASE_URL) execFileSync("npm", ["run", "-s", "db:seed:e2e"], { stdio: "inherit" });
  const baseURL = config.projects[0].use.baseURL!;
  const browser = await chromium.launch();
  try {
    for (const role of ROLES) {
      const context = await browser.newContext({ baseURL });
      const page = await context.newPage();
      await signInWithForm(page, role);
      await context.storageState({ path: path.join(__dirname, ".auth", `${role}.json`) });
      await context.close();
    }
  } finally {
    await browser.close();
  }
}
