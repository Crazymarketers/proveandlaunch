/**
 * The identity module's front door: people, businesses' directory entries, sign-in, sessions, roles and permissions,
 * product switches and identity checks. Other modules import identity from here, never from the files behind it
 * (tests/architecture/module-front-doors.test.ts), so files inside identity can move or split without breaking them
 * (review 2026-12-20, finding F-101). Identity imports no other module, so loading all of it can't make a loop.
 *
 * Sign-up, invitations, password resets and sign-in codes are behind a second door, `accounts.ts`: they send email,
 * and platform email goes out through integrations, which imports this file. Keeping them out of here means
 * integrations can use identity without an import loop (tests/architecture/module-cycles.test.ts).
 *
 * Pages and client components may still import the browser-safe files directly (`permissions.ts`,
 * `entitlements.ts`): this file also pulls in server-only code, which can't go into a browser bundle.
 */
export * from "./code-check";
export * from "./controls";
export * from "./directory";
export * from "./email-format";
export * from "./entitlements";
export * from "./errors";
export * from "./first-admin";
export * from "./kyc";
export * from "./login";
export * from "./part-switches";
export * from "./parts";
export * from "./passwords";
export * from "./permissions";
export * from "./profile";
export * from "./run-intake";
export * from "./services";
export * from "./sessions";
export * from "./staff-logins";
export * from "./totp";
export * from "./jobs";
