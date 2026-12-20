"use client";
/**
 * Error state for `/sms`.
 */

import { usePathname } from "next/navigation";
import { ErrorState } from "@/components/ui/ErrorState";

const NAMES: [RegExp, string][] = [[/^\/sms$/, "SMS"], [/send/, "Send SMS"], [/reports/, "the reports"], [/allowances/, "allowances"], [/campaigns\/./, "this campaign"], [/campaigns/, "campaigns"], [/replies/, "the inbox"], [/senders/, "sender IDs"], [/developers/, "developer settings"]];

export default function SmsError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const path = usePathname();
  const what = NAMES.find(([r]) => r.test(path))?.[1] ?? "this page";
  return <ErrorState error={error} what={what} reference={error.digest ? `SM-${error.digest}` : undefined} onRetry={reset} />;
}
