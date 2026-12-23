/**
 * Which backups to keep, which to delete, and which one to use to go back to a date.
 *
 * Two tiers live side by side in the R2 bucket: `hourly/` (one an hour, kept 72 hours, so the last three days can be
 * restored to within the hour) and `daily/` (one a day, kept 35 days). Each key is named after the minute it was taken
 * (`hourly/2026-12-11T1230Z.tar.gpg`), so these rules need only the names, never the files.
 *
 * Kept as pure functions so they are tested (platform/tests/ops/backup-retention.test.ts); the workflow
 * (.github/workflows/backup.yml) calls the command line below with the bucket listing on stdin:
 *
 *   tsx scripts/backup/retention.ts key <hourly|daily>       prints the key for a backup taken now
 *   tsx scripts/backup/retention.ts expired < keys.txt       prints the keys past their keep time, one a line
 *   tsx scripts/backup/retention.ts choose <iso-time> < keys.txt   prints the newest key taken at or before that time
 */
import { readFileSync } from "node:fs";

/** The two kinds of backup the workflow takes. */
export type Tier = "hourly" | "daily";

/** How long each tier is kept, in hours: hourly 72 (the owner asked for 48–72), daily 35 days. */
export const KEEP_HOURS: Record<Tier, number> = { hourly: 72, daily: 35 * 24 };

const KEY = /^(hourly|daily)\/(\d{4})-(\d{2})-(\d{2})T(\d{2})(\d{2})Z\.tar\.gpg$/;

/** The R2 key for a backup of this tier taken at `at`. */
export function backupKey(tier: Tier, at: Date): string {
  const iso = at.toISOString(); // 2026-12-11T12:30:00.000Z
  return `${tier}/${iso.slice(0, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}Z.tar.gpg`;
}

/** When a key's backup was taken, and its tier; null for anything that isn't one of our backups (never deleted). */
function parse(key: string): { tier: Tier; at: number } | null {
  const m = KEY.exec(key);
  if (!m) return null;
  return { tier: m[1] as Tier, at: Date.UTC(+m[2], +m[3] - 1, +m[4], +m[5], +m[6]) };
}

/** The keys whose backups are older than their tier keeps them. Unrecognised keys are never returned. */
export function expiredKeys(keys: string[], now: Date): string[] {
  return keys.filter((k) => {
    const p = parse(k);
    return p !== null && now.getTime() - p.at > KEEP_HOURS[p.tier] * 3_600_000;
  });
}

/**
 * The newest backup taken at or before `at`, from either tier: the one to restore to go back to that moment.
 * Null when every backup is newer (the time is before the oldest one kept).
 */
export function chooseBackup(keys: string[], at: Date): string | null {
  let best: { key: string; at: number } | null = null;
  for (const k of keys) {
    const p = parse(k);
    if (p && p.at <= at.getTime() && (!best || p.at > best.at)) best = { key: k, at: p.at };
  }
  return best?.key ?? null;
}

if (require.main === module) {
  const [cmd, arg] = process.argv.slice(2);
  const stdinKeys = () => readFileSync(0, "utf8").split("\n").map((s) => s.trim()).filter(Boolean);
  if (cmd === "key" && (arg === "hourly" || arg === "daily")) {
    console.log(backupKey(arg, new Date()));
  } else if (cmd === "expired") {
    for (const k of expiredKeys(stdinKeys(), new Date())) console.log(k);
  } else if (cmd === "choose" && arg && !Number.isNaN(Date.parse(arg))) {
    const k = chooseBackup(stdinKeys(), new Date(arg));
    if (!k) { console.error(`No backup kept from at or before ${arg}`); process.exit(1); }
    console.log(k);
  } else {
    console.error("Usage: retention.ts key <hourly|daily> | expired | choose <iso-time>   (keys on stdin)");
    process.exit(2);
  }
}
