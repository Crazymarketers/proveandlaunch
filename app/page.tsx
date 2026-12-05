/**
 * Page `/`: sends each signed-in person to their own workspace.
 */

import { redirect } from "next/navigation";
import { getSession } from "@/modules/identity/sessions";
import { sessionToken } from "@/shared/security/request-context";
import { homeFor } from "@/shared/security/home";

/** The site root sends each person to their own workspace, so business users never land on the staff console. */
export default async function Home() {
  const me = await getSession(await sessionToken());
  redirect(homeFor(me?.role ?? null));
}
