/** Choices exactly as drawn on the onboarding and settings screens. */
export const INDUSTRIES = ["Software", "Professional services", "Finance", "Healthcare", "Retail", "Transport", "Other"] as const;
/** Team size choices on the onboarding screen. */
export const TEAM_SIZES = ["Just me", "2–10", "11–50", "51–200", "More than 200"] as const;
/** "Sign people out after": the security standard caps sessions at 8 hours, so 24 hours isn't offered. */
export const SIGN_OUT_AFTER = { "1 hour": 1, "8 hours": 8 } as const;
/** How long call recordings may be kept. */
export const KEEP_RECORDINGS = ["90 days", "1 year", "2 years"] as const;
/** Credit pack sizes an owner can buy. */
export const CREDIT_PACKS = [1000, 5000, 20000] as const;
/** Days selling keeps going after a failed payment, while the card is updated (the design's notice). Billing owns it. */
export { PAYMENT_GRACE_DAYS } from "@/modules/billing/standing";
