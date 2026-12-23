import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { SlidePuzzle, shuffled, slide, solved } from "@/components/sms/SlidePuzzle";

/** The sliding puzzle on Send SMS (owner, 22 Dec 2026): tiles slide only into the gap, and every shuffle can be solved. */
describe("sliding puzzle", () => {
  it("slides a tile next to the gap, and nothing else", () => {
    const start = [1, 2, 3, 4, 5, 6, 7, 8, 0];
    expect(slide(start, 7)).toEqual([1, 2, 3, 4, 5, 6, 7, 0, 8]);
    expect(slide(start, 0)).toEqual(start);
    expect(solved(slide(slide(start, 7), 8))).toBe(true);
  });
  it("shuffles to a board that isn't solved but can be, since it is made by sliding", () => {
    let r = 0.1;
    const b = shuffled(60, () => (r = (r * 9301 + 49297) % 233280 / 233280));
    expect(solved(b)).toBe(false);
    expect([...b].sort()).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    // Solvable on a 3×3 board: an even number of inversions among the tiles.
    const tiles = b.filter((t) => t);
    const inv = tiles.reduce((a, t, i) => a + tiles.slice(i + 1).filter((u) => u < t).length, 0);
    expect(inv % 2).toBe(0);
  });
  it("draws eight tiles as buttons, so the keyboard can play too", () => {
    const html = renderToStaticMarkup(<SlidePuzzle />);
    expect(html.match(/aria-label="Slide tile \d"/g)?.length).toBe(8);
    expect(html).toContain("Shuffle the tiles");
  });
});
