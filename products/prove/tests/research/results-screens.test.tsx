import { describe, it, expect, beforeAll } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { mockResult } from "../../../../tests/helpers/mock-result";
import { businessView, type BusinessResult } from "@/products/prove/research/types";
import { Evidence, Objections, OpinionShift, Reactions, Recommendations, Scoreboard, Verdict } from "@/app/marketing/experiments/[experimentId]/results/Sections";

const TENANT = "22222222-2222-4222-8222-222222222222";
let r: BusinessResult;

beforeAll(async () => { r = businessView(await mockResult(TENANT, "reaction", 3)); });

const all = () => renderToStaticMarkup(<>
  <Verdict r={r} trackRecord="Reaction: 7 of 10 past predictions matched" />
  <Scoreboard r={r} />
  <Reactions r={r} filters={{}} base="/marketing/experiments/x/results" interactive />
  <OpinionShift r={r} />
  <Objections r={r} />
  <Recommendations r={r} />
  <Evidence r={r} />
</>);

describe("results page sections", () => {
  it("shows every section in order, with headings for screen readers", () => {
    const html = all();
    const order = ["Verdict", "Scoreboard", "Reactions", "How opinion moved", "Objections", "Themes", "Recommendations", "Evidence"].map((h) => html.indexOf(`>${h}<`));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html).toContain("Confidence: Low");
    expect(html).toContain("Track record: Reaction: 7 of 10");
  });
  it("never shows an engine name, our LLM or our cost", () => {
    const html = all().toLowerCase();
    for (const w of ["mock-llm", "mock-0000000", "tinytroupe", "concordia", "mirofish", "agentsociety", "amountcents", "llmmodel"]) expect(html).not.toContain(w);
  });
  it("labels every persona card as simulated and links to its reasoning", () => {
    const html = all();
    expect((html.match(/>Simulated persona</g) ?? []).length).toBe(r.personaReactions.length);
    expect(html).toContain("?persona=P01");
  });
  it("the Social reaction model gets a timeline across rounds", () => {
    expect(all()).toContain("Timeline across rounds");
    expect(all()).toContain("Round 3");
  });
  it("shows how many of the panel raised each objection", () => {
    const o = r.objections[0];
    expect(all()).toContain(`${Math.round(o.frequency * 20)} of 20`);
  });
  it("filters that match nobody show an empty state with a way back", () => {
    const html = renderToStaticMarkup(<Reactions r={r} filters={{ sentiment: "positive", objection: "nothing like this" }} base="/b" interactive />);
    expect(html).toContain("No personas match these filters");
    expect(html).toContain("Clear filters");
  });
  it("evidence links open safely in a new tab; sources without a link are plain text", () => {
    const html = renderToStaticMarkup(<Evidence r={r} />);
    expect(html).toMatch(/href="https:\/\/example\.com\/research\/sample-source" target="_blank" rel="noopener noreferrer nofollow"/);
    expect(html).not.toMatch(/href="(javascript|data):/);
  });
  it("engine text is shown as text, never as HTML", () => {
    const x = { ...r, verdict: "<img src=x onerror=alert(1)> wins." };
    const html = renderToStaticMarkup(<Verdict r={x} />);
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });
  it("the print view leaves out filters and buttons", () => {
    const html = renderToStaticMarkup(<Reactions r={r} filters={{}} base="" interactive={false} />);
    expect(html).not.toContain("<form");
    expect(html).not.toContain("Read reasoning");
  });
});
