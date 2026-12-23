/**
 * Objection categories, so a predicted objection ("Price feels high for a small team") and what real customers said
 * ("we can't justify the monthly cost") can be compared. Keyword rules for now; an AI classifier can replace categorise()
 * later without changing anything that reads the categories.
 */
export const CATEGORIES = ["price", "timing", "fit", "trust", "competitor", "authority", "need", "other"] as const;
/** A category for an objection or reason. */
export type Category = (typeof CATEGORIES)[number];
/** How each category is shown. */
export const CATEGORY_LABEL: Record<Category, string> = {
  price: "Price", timing: "Timing", fit: "Fit with how they work", trust: "Trust", competitor: "Already use something else",
  authority: "Someone else decides", need: "No real need", other: "Other",
};

// Checked in this order: the first match wins ("already use another tool" is a competitor, not a fit problem).
const RULES: [Category, RegExp][] = [
  ["competitor", /\b(already (use|have|got|work with)|another (tool|provider|vendor|company|system)|competitor|current provider|happy with (our|what))\b/i],
  ["price", /\b(price|pric(ey|y)|cost|costs|costly|expensive|cheap|afford|budget|money|monthly fee|fees?|justify|roi|too much)\b|[$£€₦]\s?\d/i],
  ["timing", /\b(not now|later|next (week|month|quarter|year)|busy|timing|bad time|after (the|our)|call back|maybe in|not (yet|ready)|setup time|time to set up)\b/i],
  ["authority", /\b(partner|boss|owner decides|my (manager|wife|husband|team)|ask (my|the)|board|sign[- ]off|approval|decision maker|not my call)\b/i],
  ["trust", /\b(trust|cold|scam|reviews?|proof|case study|data goes|privacy|secure|security|who can see|risky|not sure customers)\b/i],
  ["fit", /\b(fit|tools?|integrat\w*|work with|compatible|our system|workflow|contract|locked|staff (may|will|would) push|push back|too (small|big))\b/i],
  ["need", /\b(don'?t (really )?(need|miss)|no need|not a problem|we'?re fine|not interested|never miss)\b/i],
];

/** Puts free text into a category with simple keyword rules; "other" when none match. */
export function categorise(text: string): Category {
  for (const [c, re] of RULES) if (re.test(text)) return c;
  return "other";
}

/** The category an outcome tag stands for on its own ("Too expensive" is a price objection). */
export function categoryOfOutcome(outcome: string): Category | null {
  return outcome === "too_expensive" ? "price" : outcome === "not_now" ? "timing" : outcome === "wrong_fit" ? "fit" : null;
}
