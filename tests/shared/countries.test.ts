import { describe, expect, it } from "vitest";
import { COUNTRIES } from "@/shared/countries";

describe("COUNTRIES", () => {
  it("lists each country once, so form dropdowns have unique options and React keys", () => {
    const dupes = COUNTRIES.filter((c, i) => COUNTRIES.indexOf(c) !== i);
    expect(dupes).toEqual([]);
  });

  it("is sorted the way a person reads it", () => {
    const sorted = [...COUNTRIES].sort((a, b) => a.localeCompare(b, "en"));
    expect(COUNTRIES).toEqual(sorted);
  });
});
