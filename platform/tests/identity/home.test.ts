import { describe, it, expect } from "vitest";
import { homeFor } from "@/shared/security/home";

describe("where the home page sends people", () => {
  it("sends each role to the workspace it can open", () => {
    expect(homeFor(null)).toBe("/sign-in");
    expect(homeFor("super_admin")).toBe("/console");
    expect(homeFor("owner")).toBe("/app");
    // /app passes salespeople on to /sales, so business roles never land on the staff-only console.
    expect(homeFor("sales")).toBe("/app");
    expect(homeFor("marketing_lead")).toBe("/marketing");
    expect(homeFor("marketing_member")).toBe("/marketing");
  });
});
