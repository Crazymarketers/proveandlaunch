/**
 * Page `/setup`. One-time: creates the first super admin. Looks like a missing page once a super admin exists or SETUP_TOKEN is unset.
 * Permission checked on the server: none; it works once, with the SETUP_TOKEN, until a super admin exists.
 */
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { platformHasAdmin, setupEnabled, staffDomain } from "@/platform/identity/first-admin";
import { FirstAdmin } from "./FirstAdmin";

export const metadata: Metadata = { title: "Set up the console", robots: { index: false } };
export const dynamic = "force-dynamic";

export default async function Page() {
  if (!setupEnabled() || (await platformHasAdmin())) notFound();
  return <FirstAdmin domain={staffDomain()} />;
}
