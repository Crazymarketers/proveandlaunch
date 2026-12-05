/**
 * Design tag (`.tag`) in one of its tones.
 */

import type { ReactNode } from "react";
/** A tag's tone. */
export type TagTone = "ok" | "alert" | "lime" | "ink" | "ghost";
/** Design `.tag`. */
export function Tag({ tone, children, className, style }: { tone?: TagTone; children: ReactNode; className?: string; style?: React.CSSProperties }) {
  return <span className={["tag", tone, className].filter(Boolean).join(" ")} style={style}>{children}</span>;
}
/** Console status dot (`.st`): ok, warn, bad, off. */
export function Status({ tone, children }: { tone: "ok" | "warn" | "bad" | "off"; children: ReactNode }) {
  return <span className={`st ${tone}`}>{children}</span>;
}
