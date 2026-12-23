/**
 * Deletion on request (Integration Rulebook 2): the integrations module's part. Removes the person's stored provider
 * records, external links and message logs (store.ts `eraseSubjects`) in the privacy module's platform transaction.
 * It registers with privacy (platform/privacy/erasers.ts) so privacy never imports integrations (finding F-100).
 */
import "server-only";
import { registerEraser } from "@/platform/privacy";
import { eraseSubjects } from "./store";

// Provider records are counted in total, not per business, so no business is reported from here.
registerEraser("integrations", { erase: async (q, hashes) => { await eraseSubjects(q, hashes); return []; } });
