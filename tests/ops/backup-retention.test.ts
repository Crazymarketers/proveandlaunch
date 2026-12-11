/**
 * Tests for the backup keep-and-pick rules (scripts/backup/retention.ts): hourly backups are kept 72 hours, daily
 * backups 35 days, and "go back to a date" picks the newest backup taken at or before that time.
 */
import { describe, it, expect } from "vitest";
import { backupKey, chooseBackup, expiredKeys, KEEP_HOURS } from "@/scripts/backup/retention";

const NOW = new Date("2026-12-11T12:30:00Z");

describe("backup retention", () => {
  it("names a backup by its tier and the minute it was taken", () => {
    expect(backupKey("hourly", NOW)).toBe("hourly/2026-12-11T1230Z.tar.gpg");
    expect(backupKey("daily", NOW)).toBe("daily/2026-12-11T1230Z.tar.gpg");
  });

  it("keeps hourly backups 72 hours and daily backups 35 days", () => {
    expect(KEEP_HOURS).toEqual({ hourly: 72, daily: 35 * 24 });
    const keys = [
      "hourly/2026-12-08T1229Z.tar.gpg", // 72h 1m old: goes
      "hourly/2026-12-08T1231Z.tar.gpg", // 71h 59m old: stays
      "hourly/2026-12-11T1205Z.tar.gpg",
      "daily/2026-11-06T0717Z.tar.gpg", // 35 days 5h old: goes
      "daily/2026-11-07T0717Z.tar.gpg", // 34 days old: stays
      "daily/not-a-backup.txt", // never touched: not one of ours
    ];
    expect(expiredKeys(keys, NOW)).toEqual(["hourly/2026-12-08T1229Z.tar.gpg", "daily/2026-11-06T0717Z.tar.gpg"]);
  });

  it("picks the newest backup taken at or before the time asked for, across both tiers", () => {
    const keys = ["daily/2026-12-10T0717Z.tar.gpg", "hourly/2026-12-11T0905Z.tar.gpg", "hourly/2026-12-11T1005Z.tar.gpg", "daily/2026-12-11T0717Z.tar.gpg"];
    expect(chooseBackup(keys, new Date("2026-12-11T10:00:00Z"))).toBe("hourly/2026-12-11T0905Z.tar.gpg");
    expect(chooseBackup(keys, new Date("2026-12-11T08:00:00Z"))).toBe("daily/2026-12-11T0717Z.tar.gpg");
    expect(chooseBackup(keys, new Date("2026-12-10T12:00:00Z"))).toBe("daily/2026-12-10T0717Z.tar.gpg");
    expect(chooseBackup(keys, new Date("2026-12-01T00:00:00Z"))).toBeNull();
  });
});
