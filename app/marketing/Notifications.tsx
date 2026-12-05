"use client";
/**
 * Marketing notifications control (client): marks your own updates as read.
 */

import { useRun } from "@/components/console/useRun";
import * as A from "./actions";

/** Clears the "New" marks on your own updates. */
export function Notifications() {
  const { fire, pending } = useRun();
  return <button type="button" className="btn ghost sm" disabled={pending} onClick={() => fire(A.markNotificationsRead())}>Mark all as read</button>;
}
