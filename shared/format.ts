/** Display helpers matching the design's number and date formats. */
export const num = (n: number) => Math.round(n).toLocaleString("en-US");
/** Whole dollars with a thousands separator and a proper minus sign, like "−$1,200". */
export const money = (n: number) => (n < 0 ? "−$" : "$") + Math.abs(Math.round(n)).toLocaleString("en-US");
/** Dollars to two decimal places, like "$4.50". */
export const cents = (dollars: number) => "$" + dollars.toFixed(2);
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_LONG = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;

/** "Today 10:42", "Yesterday", "28 Nov" (design audit style). */
export function when(input: Date | string, now = new Date()): string {
  const d = new Date(input);
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(now) - day(d)) / 86_400_000);
  if (diff === 0) return `Today ${hhmm(d)}`;
  if (diff === 1) return "Yesterday";
  return `${d.getDate()} ${MON[d.getMonth()]}`;
}
/** "Yesterday 18:40" style, used where the design shows a time with the day. */
export function whenWithTime(input: Date | string, now = new Date()): string {
  const w = when(input, now);
  return w.startsWith("Today") ? w : `${w} ${hhmm(new Date(input))}`;
}
/** 24-hour "HH:MM" in the server's time zone. */
export const time = (input: Date | string) => hhmm(new Date(input));
/** For things due: "Today 10:30", "Tomorrow 09:00", "3 Dec 14:00", or "Overdue · 2 Dec". */
export function due(input: Date | string, now = new Date()): string {
  const d = new Date(input);
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(d) - day(now)) / 86_400_000);
  if (d < now && diff < 0) return `Overdue · ${d.getDate()} ${MON[d.getMonth()]}`;
  if (diff === 0) return `Today ${hhmm(d)}`;
  if (diff === 1) return `Tomorrow ${hhmm(d)}`;
  return `${d.getDate()} ${MON[d.getMonth()]} ${hhmm(d)}`;
}
/** Day and short month, like "3 Dec". */
export const shortDate = (input: Date | string) => { const d = new Date(input); return `${d.getDate()} ${MON[d.getMonth()]}`; };
/** Short month name, like "Dec". */
export const monthShort = (d: Date) => MON[d.getMonth()];
/** Full month name, like "December". */
export const monthLong = (d: Date) => MONTH_LONG[d.getMonth()];
/** Relative time for activity feeds: "Just now", "5 min ago", "3 h ago", then a date. */
export function ago(input: Date | string, now = Date.now()): string {
  const m = Math.round((now - new Date(input).getTime()) / 60_000);
  if (m < 1) return "Just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  return when(input);
}
/** Up to two initials from a name, for avatars. */
export const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((p) => p[0]!.toUpperCase()).join("");
const DAY_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
/** "Monday 30 November" (dashboard eyebrow). */
export const dayLong = (d: Date) => `${DAY_LONG[d.getDay()]} ${d.getDate()} ${MONTH_LONG[d.getMonth()]}`;
/** "14 December". */
export const dayMonth = (input: Date | string) => { const d = new Date(input); return `${d.getDate()} ${MONTH_LONG[d.getMonth()]}`; };
/** "28 Nov 2026" (invoice dates). */
export const fullDate = (input: Date | string) => { const d = new Date(input); return `${d.getDate()} ${MON[d.getMonth()]} ${d.getFullYear()}`; };
