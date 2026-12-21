/**
 * Notices control (client): marks the person's own notices as read. Only their own view changes.
 */
"use client";
import { useRun } from "@/components/console/useRun";
import { markNoticesRead } from "../actions";

/** Clears the "New" marks. */
export function MarkRead() {
  const { fire, pending } = useRun();
  return <button type="button" className="btn ghost" disabled={pending} onClick={() => fire(markNoticesRead())}>Mark all as read</button>;
}
