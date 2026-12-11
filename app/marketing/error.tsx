"use client";
/**
 * Error state for `/marketing`.
 */

import { usePathname } from "next/navigation";
import { ErrorState } from "@/components/ui/ErrorState";

const NAMES: [RegExp, string][] = [[/^\/marketing$/, "marketing"], [/approvals\/./, "this approval"], [/approvals/, "approvals"], [/campaigns/, "campaigns"], [/playbooks/, "playbooks"]];

export default function MarketingError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const path = usePathname();
  const what = NAMES.find(([r]) => r.test(path))?.[1] ?? "this page";
  return <ErrorState error={error} what={what} reference={error.digest ? `MK-${error.digest}` : undefined} onRetry={reset} />;
}
