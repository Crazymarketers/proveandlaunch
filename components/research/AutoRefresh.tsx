"use client";
/**
 * Auto-refresh (client) for pages that show something still running.
 */

import { useEffect } from "react";
import { useRouter } from "next/navigation";

/** Reloads the server data every few seconds while something is still running (a run, a round, a persona answer). */
export function AutoRefresh({ everyMs = 5000, label }: { everyMs?: number; label: string }) {
  const router = useRouter();
  useEffect(() => {
    const id = setInterval(() => router.refresh(), everyMs);
    return () => clearInterval(id);
  }, [router, everyMs]);
  return <span className="sr-only" role="status" aria-live="polite">{label}</span>;
}
