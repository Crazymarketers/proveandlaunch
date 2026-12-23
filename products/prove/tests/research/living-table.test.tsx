import { describe, it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { writeFileSync, mkdirSync } from "node:fs";

vi.mock("@/app/marketing/research/actions", () => ({ experimentActivity: async () => ({ ok: false }), focusGroup: async () => ({ ok: false }), editGroupPersona: async () => ({ ok: true }) }));

/**
 * The living table (2026-12-11): people take their seats as they are written, think alone, then talk in turn with their
 * own objections, a critic pushes back, and it's pulled together. Everything it shows comes from real data.
 */
const guests = [
  { initials: "CE", name: "CEO, Lagos · Needs proof", lines: ["Costs are rising for businesses in Nigeria, so new spending needs a fast payback"] },
  { initials: "PO", name: "Payroll officer · Early adopter", lines: ["Will drop it quickly if the first week disappoints"] },
  { initials: "FB", name: "Finance or budget holder · Price-conscious", lines: ["Will push back on price"] },
  { initials: "HS", name: "Happy with spreadsheets · Sceptic", lines: ["Doesn’t see why to change what already works"] },
];

describe("the living table", () => {
  it("picks the step from the experiment's status", async () => {
    const { modeFor } = await import("@/app/marketing/experiments/LivingTable");
    expect(modeFor("preparing", 0)).toBe("gathering");
    expect(modeFor("preparing", 2)).toBe("seating");
    expect(modeFor("individual_evaluation", 6)).toBe("thinking");
    expect(modeFor("group_discussion", 6)).toBe("discussing");
    expect(modeFor("adversarial_review", 6)).toBe("challenging");
    expect(modeFor("synthesising", 6)).toBe("concluding");
  });

  it("seats people from the preparation log as each group is written", async () => {
    const { guestsFromLog, initialsOf } = await import("@/app/marketing/experiments/LivingTable");
    const log = [
      { at: "", step: "start", text: "Starting to build your focus group", done: null, total: null },
      { at: "", step: "personas", text: "Writing 2 people for Finance or budget holder (1–2 of 6)", done: 0, total: 6 },
      { at: "", step: "personas", text: "Writing person 3 of 6: CEO", done: 2, total: 6 },
    ] as never;
    const r = guestsFromLog(log);
    expect(r.total).toBe(6);
    expect(r.guests.map((g) => g.initials)).toEqual(["FB", "FB", "CE"]);
    expect(initialsOf("Happy with spreadsheets")).toBe("HS");
  });

  it("draws empty chairs while preparing, and the speaker with their own words while discussing", async () => {
    const { Table } = await import("@/app/marketing/experiments/LivingTable");
    const prep = renderToStaticMarkup(<Table mode="seating" guests={guests.slice(0, 2)} total={6} lines={["Reading this month’s local news in Nigeria"]} />);
    expect((prep.match(/class="lt-seat"/g) ?? []).length).toBe(4); // four empty chairs
    expect((prep.match(/class="lt-seat in"/g) ?? []).length).toBe(2);
    expect(prep).toContain("Taking their seats");
    expect(prep).toContain("Reading this month’s local news in Nigeria");
    const talk = renderToStaticMarkup(<Table mode="discussing" guests={guests} total={4} lines={[]} />);
    expect(talk).toContain("lt-seat in on");
    expect(talk).toContain("CEO, Lagos · Needs proof");
    expect(talk).toContain("Costs are rising for businesses in Nigeria");
    expect(talk).toContain("lt-thread");
    expect(talk).toContain('role="img"');
    expect(talk).toContain('aria-live="polite"');
    const critic = renderToStaticMarkup(<Table mode="challenging" guests={guests} total={4} lines={[]} />);
    expect(critic).toContain(">Critic<");
    mkdirSync("/tmp/visual", { recursive: true });
    writeFileSync("/tmp/visual/living-table.html", [prep, talk, critic, renderToStaticMarkup(<Table mode="thinking" guests={guests} total={4} lines={[]} />)].join("\n"));
  });

  it("keeps big groups readable: at most 12 seats, with a count of everyone", async () => {
    const { Table } = await import("@/app/marketing/experiments/LivingTable");
    const many = Array.from({ length: 30 }, (_, k) => ({ ...guests[k % 4] }));
    const html = renderToStaticMarkup(<Table mode="thinking" guests={many} total={30} lines={[]} />);
    expect((html.match(/lt-seat in/g) ?? []).length).toBe(12);
    expect(html).toContain("30 people (12 shown)");
  });
});
