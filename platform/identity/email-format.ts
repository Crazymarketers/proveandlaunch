/**
 * The light shape check for an email address. Its own file, with no imports, so staff logins and other modules can use
 * it through identity's main door without loading sign-up, which sends email (finding F-100, step 4).
 */

/** A light shape check for an email address (and at most 320 characters). */
export const okEmail = (e: string) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e.trim()) && e.trim().length <= 320;
