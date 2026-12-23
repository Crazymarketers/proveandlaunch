/**
 * Where each role lands after signing in.
 */

import { isMarketing, isResearch, type Role } from "@/platform/identity/permissions";

/** The first page for someone who opens the site root: staff get the console, business roles their workspace. */
export function homeFor(role: Role | null): string {
  if (!role) return "/sign-in";
  if (role === "super_admin") return "/console";
  return isMarketing(role) || isResearch(role) ? "/marketing" : "/app";
}
