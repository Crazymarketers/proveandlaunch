"use client";
/**
 * Error state for `/sales`.
 */

import { usePathname } from "next/navigation";
import { ErrorState } from "@/components/ui/ErrorState";

const NAMES: [RegExp, string][] = [[/^\/sales$/, "your day"], [/prospects\/./, "this company"], [/prospects/, "the search"], [/lists/, "your lists"], [/pipeline/, "the pipeline"], [/leads/, "this lead"], [/autopilot/, "Autopilot"], [/floor/, "the Sales Floor"], [/inbox\/./, "this message"], [/inbox/, "your inbox"], [/conversations\/./, "this call"], [/conversations/, "your conversations"], [/meetings\/./, "this meeting"], [/meetings/, "your meetings"], [/sequences/, "your sequences"]];

export default function SalesError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const path = usePathname();
  const what = NAMES.find(([r]) => r.test(path))?.[1] ?? "this page";
  return <ErrorState error={error} what={what} reference={error.digest ? `SL-${error.digest}` : undefined} onRetry={reset} />;
}
