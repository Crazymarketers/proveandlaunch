"use client";
/**
 * Error state for `/app`.
 */

import { usePathname } from "next/navigation";
import { ErrorState } from "@/components/ui/ErrorState";

const NAMES: [RegExp, string][] = [[/^\/app$/, "dashboard"], [/team\/./, "this person"], [/team/, "team"], [/sales/, "sales"], [/research/, "the research overview"], [/billing\/plan/, "plans"],
  [/billing\/credits/, "credits"], [/billing/, "billing"], [/settings/, "settings"], [/activity/, "activity"]];

export default function BusinessError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const path = usePathname();
  const what = NAMES.find(([r]) => r.test(path))?.[1] ?? "this page";
  return <ErrorState error={error} what={what} reference={error.digest ? `BZ-${error.digest}` : undefined} onRetry={reset} />;
}
