/**
 * The experiment screens after something went wrong, and small reading and accessibility fixes (five-product review,
 * 23 Dec 2026): a stopped or failed experiment offers another try on its own page, statuses are said in words, and no
 * page puts a second main landmark inside the app's own.
 */
import { describe, it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Progress } from "@/products/prove/research";

vi.mock("@/app/marketing/research/actions", () => ({}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push() {}, refresh() {} }) }));

const ROOT = join(__dirname, "../../../..");
const progress = (o: Partial<Progress>): Progress => ({
  id: "11111111-1111-4111-8111-111111111111", modelType: "ad_test", modelName: "Ad", briefPreview: "A brief", status: "failed", label: "Failed", percent: 0, error: null,
  updatedAt: new Date(), stages: [], resultsReady: false, ran: false, ...o,
} as Progress);
async function page(o: Partial<Progress>) {
  const { LiveProgress } = await import("@/app/marketing/experiments/[experimentId]/LiveProgress");
  return renderToStaticMarkup(<LiveProgress initial={progress(o)} canApprove />);
}

describe("trying again from the experiment's own page", () => {
  it("a preparation that failed says so and offers to build the focus group again", async () => {
    const html = await page({ status: "failed", error: "We couldn’t gather evidence." });
    expect(html).toContain("The focus group couldn’t be built");
    expect(html).toContain("We couldn’t gather evidence.");
    expect(html).toContain("Build focus group");
  });
  it("one that was stopped while preparing offers it too", async () => {
    const html = await page({ status: "cancelled", label: "Cancelled" });
    expect(html).toContain("Experiment stopped");
    expect(html).toContain("Build focus group");
  });
  it("a run that failed offers to run again, and keeps one main button", async () => {
    const html = await page({ status: "failed", ran: true, error: "The research run couldn’t finish. Try running it again." });
    expect(html).toContain("The run couldn’t finish");
    expect(html).toContain("Run it again");
    expect(html).not.toContain("Build the focus group");
    expect(html.match(/class="btn lime"/g)?.length ?? 0).toBeLessThanOrEqual(1);
  });
});

describe("page structure", () => {
  function* pages(dir: string): Generator<string> {
    for (const n of readdirSync(dir)) { const p = join(dir, n); if (statSync(p).isDirectory()) yield* pages(p); else if (n === "page.tsx") yield p; }
  }
  it("marketing pages don't add a second <main>: the app's frame already has one", () => {
    expect([...pages(join(ROOT, "app/marketing"))].filter((f) => readFileSync(f, "utf8").includes("<main"))).toEqual([]);
  });
  it("wide tables can be scrolled with the keyboard", () => {
    const files = ["app/marketing/learning/LearningView.tsx", "app/marketing/approvals/page.tsx"];
    for (const f of files) for (const m of readFileSync(join(ROOT, f), "utf8").matchAll(/className="tbl-wrap"([^>]*)>/g)) expect(m[1], f).toMatch(/role="region".*aria-label=.*tabIndex=\{0\}/);
  });
  it("the wizard's step list scrolls sideways on a phone, so the keyboard can reach it", () => {
    expect(readFileSync(join(ROOT, "app/marketing/research/new/NewExperiment.tsx"), "utf8")).toMatch(/<ol className="steps"[^>]*tabIndex=\{0\}/);
  });
  it("a notice's button moves under its words on a phone instead of squashing them", () => {
    expect(readFileSync(join(ROOT, "styles/proveandlaunch.css"), "utf8")).toMatch(/@media \(max-width:760px\)\{\.notice\{flex-wrap:wrap\}\.notice>\.grow\{flex:1 1 200px\}/);
  });
  it("the exported PDF keeps its dark verdict and score bars, and fits a phone", () => {
    const page = readFileSync(join(ROOT, "app/marketing/experiments/[experimentId]/results/print/page.tsx"), "utf8");
    expect(page).toContain("print-color-adjust:exact");
    expect(page).toContain("body,.app,.main{background:#fff!important}");
    expect(page).toMatch(/className="stack s20" style=\{\{[^}]*width: "100%"[^}]*minWidth: 0/);
  });
});

describe("a long line in the live log", () => {
  it("ends at a whole word and shows that there was more", async () => {
    const { logText } = await import("@/products/prove/research/layer-repo");
    const long = "You suggested Dental clinics. We kept them (4 of 10 people) and added owner, person who would use it every day, finance or budget holder, IT or operations gatekeeper, loyal to how it is done today, so the decision is tested from every side.";
    const cut = logText(long);
    expect(cut.length).toBeLessThanOrEqual(200);
    expect(cut.endsWith("…")).toBe(true);
    expect(long.startsWith(cut.slice(0, -1))).toBe(true);
    expect(long[cut.length - 1]).toMatch(/[\s,]/);
    expect(logText("Short line")).toBe("Short line");
    expect(logText("x".repeat(300)).length).toBeLessThanOrEqual(200);
  });
});
