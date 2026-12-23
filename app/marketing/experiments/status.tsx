/**
 * The experiment status tag.
 */

import type { Status } from "@/products/prove/research";

/** Status as the console's dot-and-label (`.st`): green done, amber working, red failed, grey not started or stopped. */
export function statusTag(s: Status, label: string) {
  const cls = s === "complete" ? "st ok" : s === "failed" ? "st bad" : s === "draft" || s === "cancelled" ? "st off" : "st warn";
  return <span className={cls}>{label}</span>;
}
