/**
 * How long an approval has waited. Slow, unclear approvals are the most common complaint about marketing workflow tools
 * (docs/industry/marketing/RULES.md, IND-018), so the inbox shows each item's age, marks it overdue after 24 hours and
 * says the owner should step in after 72. Pure, so the page and any reminder job share one rule.
 */

/** Hours after which a waiting approval is overdue. */
export const OVERDUE_HOURS = 24;
/** Hours after which the owner is asked to step in. */
export const ESCALATE_HOURS = 72;

/** An approval's age in plain words, and whether it's overdue or needs the owner. */
export type Waiting = { label: string; overdue: boolean; escalate: boolean };

/** How long an item sent at `since` has been waiting at `now`. */
export function waiting(since: Date, now = new Date()): Waiting {
  const hours = Math.max(0, (now.getTime() - since.getTime()) / 3600_000);
  const days = Math.floor(hours / 24), h = Math.floor(hours);
  const label = hours < 1 ? "Waiting under an hour" : hours < 24 ? `Waiting ${h} hour${h === 1 ? "" : "s"}` : `Waiting ${days} day${days === 1 ? "" : "s"}`;
  return { label, overdue: hours >= OVERDUE_HOURS, escalate: hours >= ESCALATE_HOURS };
}
