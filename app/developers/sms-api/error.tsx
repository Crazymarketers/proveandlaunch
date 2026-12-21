/**
 * Error state for `/developers/sms-api`: the public API reference failed to render. Same ErrorState as every other
 * screen, so the message is plain and offers a retry (shared rules, section 1).
 */
"use client";
import { ErrorState } from "@/components/ui/ErrorState";

export default function ApiReferenceError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return <ErrorState error={error} what="the API reference" reference={error.digest ? `DV-${error.digest}` : undefined} onRetry={reset} />;
}
