/**
 * The admin module's front door for other modules: the price book, system alerts, audit action names and research
 * settings. Other modules import admin from here, never from the files behind it (tests/architecture/
 * module-front-doors.test.ts), so admin's files can move without breaking them (review 2026-12-20, finding F-101).
 *
 * The console's read models and commands (`console.ts`, `commands.ts`, `support.ts`, `notify.ts`) are deliberately not
 * here: they read identity, billing, business and integrations, so a module importing them would be tied into an import
 * loop (finding F-100). Only console pages use them. Everything below imports no other module except identity, which
 * imports nobody (tests/architecture/module-cycles.test.ts).
 */
export * from "./price-book";
export * from "./alerts";
export * from "./audit-labels";
export * from "./audit-filter";
export * from "./pricing-math";
export * from "./research-settings";
export * from "./storage";
