/**
 * The identity module's second front door: the account flows that send email (sign-up, invitations, password resets,
 * sign-in codes). Other modules import these from here and everything else from `./index.ts`. They are kept apart
 * because email goes out through the integrations module, which itself uses identity's main door: one door for both
 * would make identity and integrations import each other in a loop (review 2026-12-20, findings F-100 and F-101).
 */
export * from "./invitations";
export * from "./password-reset";
export * from "./signup";
export * from "./two-step";
