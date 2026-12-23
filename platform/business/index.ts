/**
 * The business module's front door for other modules: a business's own app brand (white label), its settings and the
 * sign-up options. Other modules import business from here, never from the files behind it
 * (tests/architecture/module-front-doors.test.ts), so business's files can move without breaking them (review
 * 2026-12-20, finding F-101).
 *
 * The owner screens' commands, overview and sign-up (`commands.ts`, `overview.ts`, `signup.ts`) are not here: they
 * read admin, billing, identity and sales, so another module importing them could close an import loop. Only pages use
 * them.
 */
export * from "./white-label";
export * from "./settings";
export * from "./options";
