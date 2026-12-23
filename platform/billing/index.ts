/**
 * The billing module's front door: the credit ledger, read-only standing after the grace period, accounts, the AI
 * monthly cap, payment gateways, resellers, the wallet and Stripe. Other modules import billing from here, never from
 * the files behind it (tests/architecture/module-front-doors.test.ts), so billing's files can move or split without
 * breaking them (review 2026-12-20, finding F-101).
 *
 * `receipts.ts` is left out on purpose: loading it registers the receipt email consumer, and only the job runner should
 * do that (app/api/jobs/run/route.ts), so importing billing elsewhere can't start sending receipts from a new place.
 */
export * from "./accounts";
export * from "./ai-cap";
export * from "./gateways";
export * from "./ledger";
export * from "./resellers";
export * from "./standing";
export * from "./stripe";
export * from "./wallet";
