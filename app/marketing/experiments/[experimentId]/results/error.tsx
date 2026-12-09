"use client";
/**
 * Error state for `/marketing/experiments/[experimentId]/results`.
 */

import { ErrorState } from "@/components/ui/ErrorState";
export default function ResultsError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return <ErrorState error={error} what="these results" reference={error.digest ? `RS-${error.digest}` : undefined} onRetry={reset} />;
}
