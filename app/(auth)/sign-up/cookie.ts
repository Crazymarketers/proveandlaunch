/**
 * The sign-up cookie's name, in its own file so the page and its actions share it without importing each other.
 */
/** Cookie holding the pending sign-up's token between steps. __Host- so no subdomain can set it. */
export const SIGNUP_COOKIE = "__Host-mf_signup";
/**
 * Cookie holding a referral code from a `/sign-up?ref=CODE` link (BetaSMS spec phase 2) until the business is created.
 * Only ever 8 letters and digits; the code is checked again when the business is made, and a bad one is ignored.
 */
export const REFERRAL_COOKIE = "__Host-mf_ref";
/** Cookie holding a reseller's code from a `/sign-up?reseller=CODE` link (BetaSMS spec phase 3), same rules as the referral one. */
export const RESELLER_COOKIE = "__Host-mf_reseller";
