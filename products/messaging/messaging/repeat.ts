/**
 * When the sends of a repeating campaign are due. Its own file so the calendar rule can be tested on its own.
 */

/**
 * When the next send of a series is due: `made` sends after the first, a day, week or calendar month apart. A month
 * without the first send's day (31 January, then February) uses its last day, and the series goes back to the 31st
 * after it, because each date is counted from the first send. JavaScript alone would roll it over to 3 March.
 */
export function nextRepeat(first: Date, every: "day" | "week" | "month", made: number): Date {
  const d = new Date(first);
  if (every === "day") d.setUTCDate(d.getUTCDate() + made);
  else if (every === "week") d.setUTCDate(d.getUTCDate() + 7 * made);
  else {
    const day = d.getUTCDate();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() + made);
    const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    d.setUTCDate(Math.min(day, last));
  }
  return d;
}
