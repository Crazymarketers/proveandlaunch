/**
 * The list of parts as checkboxes, product by product (client). The super admin's "one business" dialog and the
 * reseller's "what customers see" dialog show the same list, so it is drawn in one place. Ticked means on; a part under
 * one that is off can't be ticked, because it is off with it.
 *
 * It holds no rules of its own: the caller says which parts it may switch (`offered`) and the server checks the choice.
 */
"use client";
import { PART_PRODUCTS, partInfo, partOn, partParent, tidyPartsOff, type PartKey } from "@/platform/identity/parts";

/** One switch turned on or off in a list of what is off. Shared with the per-person switches on Team → person. */
export const switchPart = (off: readonly PartKey[], key: PartKey, on: boolean): PartKey[] =>
  tidyPartsOff(on ? off.filter((k) => k !== key) : [...off, key]);

const depth = (k: PartKey) => k.split(".").length - 1;

/** Renders the list. `notes` adds a word after a name, such as "Soon" for a part that isn't released to anyone. */
export function PartSwitches({ id, offered, off, onChange, notes = {} }: {
  id: string; offered: readonly PartKey[]; off: readonly PartKey[]; onChange: (off: PartKey[]) => void; notes?: Partial<Record<PartKey, string>>;
}) {
  return (
    <div className="part-switches">
      {PART_PRODUCTS.filter((p) => offered.includes(p)).map((product) => (
        <fieldset key={product}><legend className="sr-only">{partInfo(product).label}</legend>
          {offered.filter((k) => k === product || k.startsWith(product + ".")).map((k) => {
            const up = partParent(k), parentOn = !up || partOn(off, up);
            return (
              <label key={k} className="check small" style={{ paddingLeft: depth(k) * 26, opacity: parentOn ? 1 : 0.6 }}>
                <input type="checkbox" checked={partOn(off, k)} disabled={!parentOn} aria-describedby={`${id}-${k}`} onChange={(e) => onChange(switchPart(off, k, e.target.checked))} />
                <span><b>{partInfo(k).label}</b>{notes[k] && <> <span className="st warn">{notes[k]}</span></>}<small id={`${id}-${k}`} className="muted" style={{ display: "block" }}>{partInfo(k).blurb}</small></span>
              </label>
            );
          })}
        </fieldset>
      ))}
    </div>
  );
}
