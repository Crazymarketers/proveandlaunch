/**
 * The env flag that switches the platform email provider on. Its own file, with no imports, because both the mailer
 * (shared/mail/mailer.ts) and the integrations catalog read it: when the catalog read it from the mailer, and the mailer
 * sends through integrations, the two formed an import loop (review 2026-12-20, finding F-100, step 4).
 */

/** Matches the email adapter's flag in the integrations catalog: "live" sends through the provider. */
export const MAIL_FLAG = "RESEND_ADAPTER";
