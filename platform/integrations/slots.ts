/**
 * Free meeting times from a calendar's busy times. The same rules for every provider: weekdays, working hours in the
 * rep's own time zone, on the half hour, never sooner than the notice period, and never over anything busy.
 */
import type { Busy } from "./ports";

/** The rules free meeting times follow: time zone, length, working hours, step, notice and how many to offer. */
export type SlotRules = { timeZone: string; durationMin: number; days?: number; dayStart?: number; dayEnd?: number; stepMin?: number; noticeMin?: number; max?: number };
/** A free time slot. */
export type Slot = { start: string; end: string };

/** True for a time zone this runtime knows ("Europe/London"). Anything else is refused before it reaches a provider. */
export function isTimeZone(tz: string): boolean {
  if (!tz || tz.length > 64 || !/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)*$|^UTC$/.test(tz)) return false;
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; }
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function parts(t: number, tz: string) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", weekday: "short" });
    fmtCache.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour % 24, min: +p.minute, wd: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday) };
}
/** Minutes the zone is ahead of UTC at instant t. */
function offsetMin(t: number, tz: string): number {
  const p = parts(t, tz);
  return Math.round((Date.UTC(p.y, p.m - 1, p.d, p.h, p.min) - Math.floor(t / 60_000) * 60_000) / 60_000);
}
/** The instant a wall-clock time happens in a zone (the later one when clocks go back). */
export function zonedToUtc(y: number, m: number, d: number, h: number, min: number, tz: string): number {
  const guess = Date.UTC(y, m - 1, d, h, min);
  const first = guess - offsetMin(guess, tz) * 60_000;
  return guess - offsetMin(first, tz) * 60_000;
}

/** Free slots of the meeting length inside working hours in the person's time zone, minus busy times. */
export function freeSlots(busy: Busy[], rules: SlotRules, now = Date.now()): Slot[] {
  const { timeZone: tz, durationMin } = rules;
  const days = rules.days ?? 7, dayStart = rules.dayStart ?? 9, dayEnd = rules.dayEnd ?? 17, step = rules.stepMin ?? 30, notice = rules.noticeMin ?? 120, max = rules.max ?? 60;
  const blocks = busy.map((b) => [+new Date(b.start), +new Date(b.end)] as const).filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && e > s);
  const earliest = now + notice * 60_000;
  const out: Slot[] = [];
  const today = parts(now, tz);
  for (let i = 0; i <= days + 4 && out.length < max; i++) {
    const noon = zonedToUtc(today.y, today.m, today.d + i, 12, 0, tz);
    const p = parts(noon, tz);
    if (p.wd === 0 || p.wd === 6) continue;
    const close = zonedToUtc(p.y, p.m, p.d, dayEnd, 0, tz);
    for (let t = zonedToUtc(p.y, p.m, p.d, dayStart, 0, tz); t + durationMin * 60_000 <= close && out.length < max; t += step * 60_000) {
      const e = t + durationMin * 60_000;
      if (t < earliest || blocks.some(([bs, be]) => bs < e && be > t)) continue;
      out.push({ start: new Date(t).toISOString(), end: new Date(e).toISOString() });
    }
  }
  return out;
}

/** The window busy times are read for: now to the end of the last day freeSlots can offer. */
export function slotWindow(days = 7, now = Date.now()): { from: string; to: string } {
  return { from: new Date(now).toISOString(), to: new Date(now + (days + 6) * 86400_000).toISOString() };
}
