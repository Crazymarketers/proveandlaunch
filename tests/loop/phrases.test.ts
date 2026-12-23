import { describe, it, expect } from "vitest";
import { cleanPhrase } from "@/products/launch/sales/phrases";
import { categorise, categoryOfOutcome, CATEGORY_LABEL } from "@/products/prove/learning/categories";

describe("cleanPhrase (sales, before a phrase leaves the module)", () => {
  it("removes emails, phone numbers, links and the lead's and company's names, and cuts to 200 characters", () => {
    const out = cleanPhrase("Maria at Bright Smile Dental said it's too pricey, call 512 555 0142 or +1 (512) 555-0142, maria.lopez@brightsmile.example, see https://x.example/a", ["Dr. Maria Lopez", "Bright Smile Dental"]);
    expect(out).not.toMatch(/maria|bright smile|555|@|https?:/i);
    expect(out).toMatch(/too pricey/);
    expect(cleanPhrase("x".repeat(500), []).length).toBeLessThanOrEqual(200);
  });
  it("returns an empty string when nothing is left", () => {
    expect(cleanPhrase("   ", [])).toBe("");
    expect(cleanPhrase("maria@x.example", [])).toBe("");
  });
});

describe("categorise (learning)", () => {
  it("puts objections into the fixed categories", () => {
    expect(categorise("Price feels high for a small team")).toBe("price");
    expect(categorise("We can't justify the monthly cost")).toBe("price");
    // An amount on its own is about money, in any of the currencies our businesses sell in.
    expect(categorise("$500 a month is steep")).toBe("price");
    expect(categorise("They quoted us ₦200,000")).toBe("price");
    expect(categorise("Maybe next quarter")).toBe("timing");
    expect(categorise("Worried it won't fit current tools")).toBe("fit");
    expect(categorise("Not sure customers will trust it")).toBe("trust");
    expect(categorise("We already use another tool for calls")).toBe("competitor");
    expect(categorise("I need to ask my partner first")).toBe("authority");
    expect(categorise("We don't really miss calls")).toBe("need");
    expect(categorise("Blue")).toBe("other");
  });
  it("an outcome tag counts as its category when the words don't say more", () => {
    expect(categoryOfOutcome("too_expensive")).toBe("price");
    expect(categoryOfOutcome("not_now")).toBe("timing");
    expect(categoryOfOutcome("wrong_fit")).toBe("fit");
    expect(categoryOfOutcome("interested")).toBeNull();
    expect(CATEGORY_LABEL.price).toBe("Price");
  });
});
