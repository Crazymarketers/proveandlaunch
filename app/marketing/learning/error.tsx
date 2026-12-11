"use client";
/**
 * Error state for `/marketing/learning`.
 */

import { ErrorState } from "@/components/ui/ErrorState";

export default function LearningError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return <ErrorState error={error} what="Learning" reference={error.digest ? `LN-${error.digest}` : undefined} onRetry={reset} />;
}
