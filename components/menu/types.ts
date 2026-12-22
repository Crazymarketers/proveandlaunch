/**
 * The shape of every side menu and the rule for which entry is "you are here". Separate from the menus themselves so
 * the browser gets only this small file, while what a person may see is worked out on the server.
 */

/** One page in a menu. */
export type MenuItem = {
  label: string; href: string;
  /** The heading it is listed under, inside its section. */
  group?: string;
  /** SVG path. Drawn only when the person has a single section (then the menu looks as it always has). */
  icon?: string;
  /** Pages that belong to this entry but live at another address, like a lead under Pipeline. */
  also?: readonly string[];
  /** The entry is one address only: a section's home page, which would otherwise match every page under it. */
  exact?: boolean;
  /** Something waiting there, and the words a screen reader adds after the number. */
  count?: number; countLabel?: string;
};

/** One product or area: its own heading and its own pages. A section with no items is a plain link. */
export type MenuSection = {
  key: string; label: string; href: string; icon: string; items: readonly MenuItem[];
  /** Addresses that belong to the section even when no entry lists them, so the right product stays open. */
  bases: readonly string[];
};

const under = (path: string, base: string) => path === base || path.startsWith(base + "/");

/**
 * Where a page sits in the menu. The longest matching address wins, so /app/sales/setup lights up "Sales setup" and not
 * "Team sales". `view` is the ?view= part, which is all that separates Follow-ups from Pipeline.
 */
export function placeIn(menu: readonly MenuSection[], path: string, view: string | null = null): { section: MenuSection | null; item: MenuItem | null } {
  let best: { section: MenuSection; item: MenuItem | null } | null = null;
  let score = 0;
  const take = (n: number, section: MenuSection, item: MenuItem | null) => { if (n > score) { score = n; best = { section, item }; } };
  for (const s of menu) {
    for (const it of s.items) {
      const [base, query] = it.href.split("?");
      const wants = query ? new URLSearchParams(query).get("view") : null;
      if (wants && wants !== view) continue;
      if (it.exact ? path === base : under(path, base)) take(base.length + 0.5 + (wants ? 0.25 : 0), s, it);
      for (const a of it.also ?? []) if (under(path, a)) take(a.length + 0.5, s, it);
    }
    // A section's own addresses rank just under an entry of the same length.
    for (const b of s.bases) if (under(path, b)) take(b.length, s, null);
  }
  return best ?? { section: null, item: null };
}
