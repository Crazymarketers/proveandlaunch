import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { SimulationNotice, SimulationFooter, SimulatedLabel, OutcomeCaveat } from "@/components/research/Disclaimer";
import { DISCLAIMER, escapeHtml } from "@/products/prove/disclaimer/text";
import { safeNext } from "@/app/app/research/consent/next";

describe("where to go after accepting", () => {
  it.each([["/app/research", "/app/research"], ["/app/research/new?model=buyer_panel", "/app/research/new?model=buyer_panel"], ["/app", "/app"], ["/marketing/research", "/marketing/research"]])("keeps %s", (n, want) => {
    expect(safeNext(n)).toBe(want);
  });
  it("falls back to the marketing workspace for marketing roles", () => {
    expect(safeNext("https://evil.example", "/marketing")).toBe("/marketing");
  });
  it.each([undefined, "", "https://evil.example", "//evil.example", "/\\evil.example", "/app/../console", "/console", "/sales", "/marketingx", "/app?x=1#frag", "javascript:alert(1)", "/app/" + "x".repeat(300), ["/app/a", "/app/b"]])(
    "sends %s to /app instead", (n) => {
      expect(safeNext(n as never)).toBe("/app");
    });
});

describe("labels and notices", () => {
  it("labels persona cards and quotes “Simulated persona”", () => {
    expect(renderToStaticMarkup(<SimulatedLabel kind="persona" />)).toContain(">Simulated persona<");
  });
  it("labels buyer profiles and playbooks for sales “Based on AI simulation”", () => {
    expect(renderToStaticMarkup(<SimulatedLabel kind="sales" />)).toContain(">Based on AI simulation<");
  });
  it("shows the short version as a note at the top and the full version as a footer", () => {
    const top = renderToStaticMarkup(<SimulationNotice />);
    expect(top).toMatch(/role="note"/);
    expect(top).toContain(escapeHtml(DISCLAIMER.short));
    const foot = renderToStaticMarkup(<SimulationFooter />);
    expect(foot).toMatch(/^<footer/);
    for (const p of DISCLAIMER.full) expect(foot).toContain(escapeHtml(p));
  });
  it("tells desired-outcome mode that a simulated target isn't a real one", () => {
    expect(renderToStaticMarkup(<OutcomeCaveat />)).toContain(escapeHtml(DISCLAIMER.outcomeCaveat));
  });
});

describe("exports always carry the disclaimer", () => {
  // Any research export (PDF, shared link, download) must use the disclaimer helpers, so the short version is at the top and
  // the full version in the footer. Catches new export files the moment they're added.
  const ROOTS = ["products/prove/research", "app/app/research", "app/marketing", "app/api/research", "app/share", "components/research"].map((r) => join(__dirname, "../../../..", r)).filter(existsSync);
  const files = (d: string): string[] => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx)$/.test(p) ? [p] : []; });
  it("every research export, PDF or shared-link file imports the disclaimer", () => {
    const missing = ROOTS.flatMap(files).filter((f) => /(export|pdf|share)/i.test(f.split("/").pop()!) && !/@\/(products\/prove\/disclaimer|components\/research\/Disclaimer)/.test(readFileSync(f, "utf8")));
    expect(missing).toEqual([]);
  });
});
