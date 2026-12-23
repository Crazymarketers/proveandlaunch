import { describe, it, expect, vi, beforeAll } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { writeFileSync, mkdirSync } from "node:fs";
import { mockResult } from "../../../../tests/helpers/mock-result";
import { businessView } from "@/products/prove/research/types";
import { insightsFrom } from "@/products/prove/research/insights";
import type { RerunPanel } from "@/products/prove/research/reruns";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }) }));
vi.mock("@/app/marketing/experiments/[experimentId]/actions", () => ({ startRerun: async () => ({ ok: true }), decideRerun: async () => ({ ok: true }) }));

/** The rerun panel: changes and focus group choices for the owner or a lead, "Ask" wording for a member, versions with estimate vs actual. */
let panel: RerunPanel;
beforeAll(async () => {
  const r = businessView(await mockResult("33333333-3333-4333-8333-333333333333", "buyer_panel", 2));
  const imps = insightsFrom(r, { discussion: null, calibration: null }).improvements;
  panel = {
    improvements: imps, credits: { same: 40, saved: { "44444444-4444-4444-8444-444444444444": 36 } },
    savedGroups: [{ experimentId: "44444444-4444-4444-8444-444444444444", label: "AI receptionist for clinics (2026-12-01)", people: 8 }],
    reruns: [
      { id: "a", version: "Version B", rank: 1, change: imps[0].change, groupLabel: "Same focus group", status: "complete", statusLabel: "Finished", experimentId: "55555555-5555-4555-8555-555555555555", forecast: { ...imps[0].forecast, expected: 55, low: 49, high: 61 }, actual: 52, mine: false, cost: null },
      { id: "b", version: "Version C", rank: 2, change: imps[1]?.change ?? "x", groupLabel: "Same focus group", status: "requested", statusLabel: "Waiting for the owner or a marketing lead", experimentId: null, forecast: imps[0].forecast, actual: null, mine: false, cost: 40 },
    ],
    can: { start: true, ask: true },
  };
});

describe("rerun panel", () => {
  it("lets the owner or a lead pick changes and a focus group, and shows the cost before starting", async () => {
    const { Reruns } = await import("@/app/marketing/experiments/[experimentId]/results/Reruns");
    const html = renderToStaticMarkup(<Reruns experimentId="x" panel={panel} />);
    expect(html).toContain(">Rerun with an improvement<");
    expect(html).toContain("Same focus group");
    expect(html).toContain("A new focus group");
    expect(html).toContain("Another saved focus group");
    expect(html).toMatch(/up to \d+ credits/);
    expect(html).toContain("Rerun with all");
    expect(html).toContain("Version B");
    expect(html).toContain("Actual <b class=\"num\">52%</b>");
    expect(html).toContain("Start it for up to 40 credits");
    mkdirSync("/tmp/visual", { recursive: true });
    writeFileSync("/tmp/visual/reruns.html", html);
  });
  it("a member asks instead, and can't start someone's request", async () => {
    const { Reruns } = await import("@/app/marketing/experiments/[experimentId]/results/Reruns");
    const html = renderToStaticMarkup(<Reruns experimentId="x" panel={{ ...panel, can: { start: false, ask: true } }} />);
    expect(html).toContain("Ask to rerun with");
    expect(html).toContain("The owner or a marketing lead starts it.");
    expect(html).not.toContain("Start it for");
  });
});
