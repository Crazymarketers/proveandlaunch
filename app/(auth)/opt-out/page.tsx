/**
 * Page `/opt-out`. Public: anyone can opt out of contact from every business on ProveAndLaunch, and ask for their data to be deleted.
 * Permission checked on the server: none, public page (rate limited per network address).
 */
import type { Metadata } from "next";
import { OptOut } from "./OptOut";

export const metadata: Metadata = { title: "Stop hearing from us" };

export default function Page() {
  return <OptOut />;
}
