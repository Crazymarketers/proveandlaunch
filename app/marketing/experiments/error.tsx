"use client";
/**
 * Error state for `/marketing/experiments`.
 */

import { ErrorState } from "@/components/ui/ErrorState";
export default function ExperimentsError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return <ErrorState error={error} what="experiments" reference={error.digest ? `RS-${error.digest}` : undefined} onRetry={reset} />;
}
