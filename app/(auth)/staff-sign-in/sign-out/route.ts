/** POST only, so a link or image elsewhere can't sign someone out. SameSite=Lax blocks cross-site POSTs carrying the cookie. */
import type { NextRequest } from "next/server";
import { signOut } from "../../sign-out";

export async function POST(req: NextRequest) {
  return signOut(req, "/staff-sign-in");
}
