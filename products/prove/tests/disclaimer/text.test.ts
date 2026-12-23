import { describe, it, expect } from "vitest";
import { FINGERPRINTS, fingerprint } from "@/products/prove/disclaimer/fingerprint";
import { DISCLAIMER, TERMS, disclaimerText, disclaimerHtml, withDisclaimer, escapeHtml } from "@/products/prove/disclaimer/text";

const ENGINE_NAMES = /tinytroupe|concordia|mirofish|agentsociety|anthropic|openai|zep/i;

describe("disclaimer wording", () => {
  it("uses the exact checkbox and label wording", () => {
    expect(DISCLAIMER.checkbox).toBe("I understand these are AI simulations");
    expect(DISCLAIMER.personaLabel).toBe("Simulated persona");
    expect(DISCLAIMER.salesLabel).toBe("Based on AI simulation");
    expect(DISCLAIMER.outcomeCaveat).toMatch(/doesn.t (mean|guarantee)/i);
  });

  it("can't change without a new version: the wording's fingerprint is pinned per version", () => {
    // If this fails you changed the wording. Raise DISCLAIMER.version and add the new fingerprint to FINGERPRINTS,
    // so everyone is asked to accept again.
    expect(FINGERPRINTS[DISCLAIMER.version]).toBe(fingerprint());
    expect(fingerprint()).toMatch(/^[0-9a-f]{64}$/);
  });

  it("never names an engine or provider", () => {
    const all = [DISCLAIMER.short, ...DISCLAIMER.full, DISCLAIMER.outcomeCaveat, ...TERMS.sections.flatMap((s) => [s.title, ...s.body])].join(" ");
    expect(all).not.toMatch(ENGINE_NAMES);
  });

  it("marks every Terms section as a placeholder for legal review, and includes the disclaimer and a liability clause", () => {
    expect(TERMS.sections.length).toBeGreaterThan(0);
    for (const s of TERMS.sections) expect(s.placeholder).toBe(true);
    const titles = TERMS.sections.map((s) => s.title.toLowerCase());
    expect(titles.some((t) => t.includes("simulation"))).toBe(true);
    expect(titles.some((t) => t.includes("liability"))).toBe(true);
  });
});

describe("disclaimer for exports", () => {
  it("gives plain text for PDFs", () => {
    expect(disclaimerText("short")).toBe(DISCLAIMER.short);
    expect(disclaimerText("full")).toBe(DISCLAIMER.full.join("\n\n"));
  });

  it("wraps an export body with the short version on top and the full version at the bottom", () => {
    const html = withDisclaimer("<main>RESULTS</main>");
    const top = html.indexOf(escape(DISCLAIMER.short));
    const body = html.indexOf("<main>RESULTS</main>");
    const bottom = html.indexOf(escape(DISCLAIMER.full[0]));
    expect(top).toBeGreaterThanOrEqual(0);
    expect(top).toBeLessThan(body);
    expect(bottom).toBeGreaterThan(body);
    expect(html).toContain(`data-disclaimer-version="${DISCLAIMER.version}"`);
  });

  it("escapes text going into HTML, and labels the blocks for screen readers", () => {
    expect(escapeHtml(`<script>alert("x")</script> & 'y'`)).toBe("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;y&#39;");
    expect(disclaimerHtml("full")).toMatch(/^<(footer|aside)[^>]*>/);
    expect(disclaimerHtml("short")).toMatch(/^<(aside|div)[^>]*role="note"/);
  });
});

const escape = escapeHtml;
