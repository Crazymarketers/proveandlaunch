/**
 * Page `/marketing/[...missing]`: catch-all inside the marketing workspace (the layout has already checked `marketing.workspace`).
 * Permission checked on the server: `marketing.workspace` (marketingPage).
 */

import { notFound } from "next/navigation";
import { marketingPage } from "../page-guard";

/** Any marketing address without a page yet shows the marketing "not open yet" state inside the workspace. */
export default async function Missing() {
  await marketingPage();
  notFound();
}
