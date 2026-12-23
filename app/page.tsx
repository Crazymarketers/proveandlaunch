/**
 * Page `/`: sends each signed-in person to their own workspace.
 * Permission checked on the server: none of its own; it reads the session and redirects to the person's workspace, which checks its own.
 */

import { redirect } from "next/navigation";
import { getSession } from "@/platform/identity/sessions";
import { sessionToken } from "@/shared/security/request-context";
import { homeFor } from "@/shared/security/home";

/** The site root sends each person to their own workspace, so business users never land on the staff console. */
export default async function Home() {
  const me = await getSession(await sessionToken());
  redirect(homeFor(me?.role ?? null));
}
