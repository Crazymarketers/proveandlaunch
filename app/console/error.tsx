"use client";
/**
 * Error state for `/console`.
 */

import { ErrorState } from "@/components/ui/ErrorState";
import { usePathname } from "next/navigation";

const NAMES: [RegExp, string][] = [
  [/^\/console$/, "overview"], [/revenue/, "revenue"], [/businesses\/new/, "the new business form"], [/businesses\/./, "this business"], [/businesses/, "businesses"],
  [/products/, "products"], [/plans\/credits/, "credit balances"], [/plans/, "plans"], [/integrations\/keys/, "keys"], [/integrations\/./, "this integration"],
  [/integrations/, "integrations"], [/research/, "research engines"], [/sms\/partners/, "SMS partners"], [/sms\/routes/, "SMS routes"], [/sms\/senders/, "sender IDs"], [/sms\/countries/, "reply settings"], [/sms/, "the SMS gateway"], [/routing\/./, "routing"], [/routing/, "routing"], [/oversight\/access/, "support access"], [/oversight/, "oversight"],
  [/security\/./, "this alert"], [/security/, "security alerts"], [/health\/./, "this incident"], [/health/, "system health"], [/audit\/./, "this audit event"], [/audit/, "the audit log"],
];

export default function ConsoleError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const path = usePathname();
  const what = NAMES.find(([r]) => r.test(path))?.[1] ?? "this page";
  return <ErrorState error={error} what={what} reference={error.digest ? `PC-${error.digest}` : undefined} onRetry={reset} />;
}
