/**
 * Loading state for `/marketing/experiments/[experimentId]/results`.
 */

import { LoadingState } from "@/components/ui/States";
export default function Loading() { return <LoadingState kpis={0} rows={6} />; }
