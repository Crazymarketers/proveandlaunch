/**
 * Page `/app/sales/setup`: redirects to the first setup section. Permission checked on the server first: the owner of a
 * business with Launch (via ownerPage; a business without Launch gets 403 before the redirect).
 */

import { redirect } from "next/navigation";
import { ownerPage } from "../../owner";

/** The setup opens on its first screen. */
export default async function SetupHome() {
  await ownerPage("business.settings", "launch");
  redirect("/app/sales/setup/outcomes");
}
