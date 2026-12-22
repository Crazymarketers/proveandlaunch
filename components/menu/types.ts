/**
 * The shape of every side menu and the rule for which entry is "you are here". Separate from the menus themselves so
 * the browser gets only this small file, while what a person may see is worked out on the server.
 */

/** One page in a menu. */
export type MenuItem = {
  /** Never changes once shipped, whatever the label says: what a business or a user may see is switched by this key. */
  key: string;
  label: string; href: string;
  /** The folding heading it is listed under, inside its section. Entries of one group sit next to each other. */
  group?: string;
  /** Pages that belong to this entry but live at another address, like a lead under Pipeline. */
  also?: readonly string[];
  /** The entry is one address only: a section's home page, which would otherwise match every page under it. */
  exact?: boolean;
  /** Something waiting there, and the words a screen reader adds after the number. */
  count?: number; countLabel?: string;
};

/** Something the product will do but can't yet. It has no address, so nobody can be sent to a page that isn't there. */
export type SoonItem = { key: string; label: string; group?: string };

/** One product or area: its own heading and its own pages. A section with no items is a plain link. */
export type MenuSection = {
  key: string; label: string; icon: string; items: readonly MenuItem[];
  /** What the product is in plain words, under its name: "Sales and marketing" under Launch. */
  sub?: string;
  /** Where the heading leads. Missing when nothing in the section works yet; the heading then only unfolds. */
  href?: string;
  /** What is coming, listed after the pages that work (owner, 22 Dec 2026: show it, marked Soon). */
  soon?: readonly SoonItem[];
  /** The line above a run of sections: "Products", "Your business". */
  heading?: string;
  /** Addresses that belong to the section even when no entry lists them, so the right product stays open. */
  bases: readonly string[];
};

const under = (path: string, base: string) => path === base || path.startsWith(base + "/");

/**
 * Where a page sits in the menu. The longest matching address wins, so /app/sales/setup lights up "Sales setup" and not
 * "Team sales". `search` is the ?query, which is all that separates Follow-ups from Pipeline and one kind of test from another.
 */
export function placeIn(menu: readonly MenuSection[], path: string, search = ""): { section: MenuSection | null; item: MenuItem | null } {
  let best: { section: MenuSection; item: MenuItem | null } | null = null;
  let score = 0;
  const now = new URLSearchParams(search);
  const take = (n: number, section: MenuSection, item: MenuItem | null) => { if (n > score) { score = n; best = { section, item }; } };
  for (const s of menu) {
    for (const it of s.items) {
      const [base, query] = it.href.split("?");
      if (query && ![...new URLSearchParams(query)].every(([k, v]) => now.get(k) === v)) continue;
      if (it.exact ? path === base : under(path, base)) take(base.length + 0.5 + (query ? 0.25 : 0), s, it);
      for (const a of it.also ?? []) if (under(path, a)) take(a.length + 0.5, s, it);
    }
    // A section's own addresses rank just under an entry of the same length.
    for (const b of s.bases) if (under(path, b)) take(b.length, s, null);
  }
  return best ?? { section: null, item: null };
}
