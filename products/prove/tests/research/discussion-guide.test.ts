import { describe, it, expect } from "vitest";
import { discussionGuide } from "@/products/prove/research/profiles";

/**
 * The discussion guide (docs/industry/research/RULES.md, IND-013): a real focus group runs from a moderator guide the
 * client sees and signs off: warm-up, broad questions, key questions, wrap-up. The approver now sees ours, in that
 * order, with the business's own questions, before approving the group.
 */
describe("discussion guide", () => {
  it("runs warm-up, alone-first, rounds, critic, interviews with the business's questions, then wrap-up", () => {
    const g = discussionGuide({ rounds: 2, questions: ["Who signs off on new software?"] }, 12);
    expect(g.map((s) => s.step)).toEqual(["Warm-up", "On their own first", "Group discussion", "Challenge", "Interviews", "Wrap-up"]);
    expect(g[2].detail).toMatch(/2 rounds/);
    expect(g[2].detail).toMatch(/speaking order changes/);
    expect(g[4].detail).toMatch(/2 people/);
    expect(g[4].questions).toEqual(["Who signs off on new software?"]);
  });
  it("says so when the business added no questions of its own", () => {
    const g = discussionGuide({ rounds: 1, questions: [] }, 5);
    expect(g[2].detail).toMatch(/1 round\b/);
    expect(g[4].detail).toMatch(/standard questions/);
  });
});
