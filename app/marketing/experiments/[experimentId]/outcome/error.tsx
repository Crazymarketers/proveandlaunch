"use client";
/**
 * Error state for `/marketing/experiments/[experimentId]/outcome`.
 */

import { ErrorState } from "@/components/ui/ErrorState";
export default function OutcomeError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return <ErrorState error={error} what="this desired outcome" reference={error.digest ? `DO-${error.digest}` : undefined} onRetry={reset} />;
}
