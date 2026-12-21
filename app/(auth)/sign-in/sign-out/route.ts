/**
 * Route `/sign-in/sign-out`: signs a business user out and returns them to `/sign-in`. The work is shared with
 * the staff route in ../../sign-out.ts.
 */
import type { NextRequest } from "next/server";
import { signOut } from "../../sign-out";

/** POST only, so a link or image elsewhere can't sign someone out. */
export async function POST(req: NextRequest) {
  return signOut(req, "/sign-in");
}
