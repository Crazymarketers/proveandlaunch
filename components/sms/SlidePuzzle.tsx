/**
 * A small sliding block puzzle at the bottom of Send SMS's Cost panel (owner, 22 Dec 2026: "at the bottom add a sliding
 * block puzzle game and you use your cursor to play it"). Eight numbered tiles on a 3×3 board: click a tile next to the
 * gap to slide it in, until they read 1 to 8. It is a separate component so the page's sending code never depends on
 * it, and it keeps no data: nothing is saved or sent.
 *
 * Every tile is a real button, so the keyboard works too (Tab to a tile, Enter to slide). Shuffles are made by sliding
 * from the solved board, so every board can be solved.
 */
"use client";
import { useState } from "react";

const SIZE = 3;
const SOLVED = [1, 2, 3, 4, 5, 6, 7, 8, 0];

/** The board cells next to [i] (up, down, left, right). */
function neighbours(i: number): number[] {
  const r = Math.floor(i / SIZE), c = i % SIZE;
  return [[r - 1, c], [r + 1, c], [r, c - 1], [r, c + 1]].filter(([y, x]) => y >= 0 && y < SIZE && x >= 0 && x < SIZE).map(([y, x]) => y * SIZE + x);
}

/** [board] with the tile at [i] slid into the gap, or the same board if it isn't next to the gap. */
export function slide(board: readonly number[], i: number): number[] {
  const gap = board.indexOf(0);
  if (!neighbours(gap).includes(i)) return [...board];
  const next = [...board];
  [next[gap], next[i]] = [next[i], 0];
  return next;
}

/** A board [moves] random slides away from solved, so it can always be solved. [rand] is swappable for tests. */
export function shuffled(moves = 80, rand: () => number = Math.random): number[] {
  let b = [...SOLVED], last = -1;
  for (let k = 0; k < moves; k++) {
    const gap = b.indexOf(0);
    const options = neighbours(gap).filter((x) => x !== last);
    const pick = options[Math.floor(rand() * options.length)];
    last = gap;
    b = slide(b, pick);
  }
  return b.join() === SOLVED.join() ? slide(b, neighbours(b.indexOf(0))[0]) : b;
}

/** Whether the tiles read 1 to 8 with the gap last. */
export const solved = (b: readonly number[]) => b.join() === SOLVED.join();

/** The puzzle panel. */
export function SlidePuzzle() {
  const [board, setBoard] = useState<number[]>(() => shuffled(80, () => 0.37));
  const [moves, setMoves] = useState(0);
  const done = solved(board);
  const tap = (i: number) => {
    if (done) return;
    const next = slide(board, i);
    if (next.join() !== board.join()) { setBoard(next); setMoves(moves + 1); }
  };
  return (
    <section className="stack s8" aria-labelledby="pz-h">
      <div className="kv"><b id="pz-h">Sliding puzzle</b><span className="small muted" aria-live="polite">{done ? `Solved in ${moves} moves` : `${moves} moves`}</span></div>
      <p className="small muted">Click a tile next to the gap to slide it. Put them in order, 1 to 8.</p>
      <div role="group" aria-label="Puzzle board" style={{ display: "grid", gridTemplateColumns: `repeat(${SIZE}, 1fr)`, gap: 6, maxWidth: 216 }}>
        {board.map((t, i) => t === 0
          ? <span key="gap" aria-hidden="true" style={{ aspectRatio: "1" }} />
          : <button key={t} type="button" className="btn ghost num" onClick={() => tap(i)} disabled={done}
              aria-label={`Slide tile ${t}`} style={{ aspectRatio: "1", padding: 0, justifyContent: "center", fontSize: 20 }}>{t}</button>)}
      </div>
      <div><button type="button" className="btn ghost sm" onClick={() => { setBoard(shuffled()); setMoves(0); }}>Shuffle the tiles</button></div>
    </section>
  );
}
