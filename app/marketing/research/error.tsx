/**
 * Error state for `/marketing/research`.
 */
"use client";
import { ErrorState } from "@/components/ui/ErrorState";
export default function ResearchError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return <ErrorState error={error} what="research" reference={error.digest ? `RS-${error.digest}` : undefined} onRetry={reset} />;
}
