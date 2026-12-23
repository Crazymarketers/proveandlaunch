/**
 * The AI simulation disclaimer pieces every research surface uses. Wording comes from products/prove/disclaimer/text.ts only.
 * - SimulationNotice: short version, top of the results page and every export.
 * - SimulationFooter: full version, bottom of the results page and every export.
 * - SimulatedLabel: "Simulated persona" on persona cards and quotes; "Based on AI simulation" on what sales receives.
 * - OutcomeCaveat: desired-outcome mode, next to the target.
 * Plain server-safe components: no state, so client components can use them too.
 */
import { Tag } from "@/components/ui/Tag";
import { DISCLAIMER } from "@/products/prove/disclaimer/text";

/** The short disclaimer at the top of the results page and every export. */
export function SimulationNotice() {
  return (
    <aside className="panel" role="note" aria-label="About these results" data-disclaimer-version={DISCLAIMER.version}>
      <div className="pad small"><b>AI simulation.</b> {DISCLAIMER.short}</div>
    </aside>
  );
}

/** The footer every research page carries: results are simulated, not real people. */
export function SimulationFooter() {
  return (
    <footer className="tiny stack" aria-label="AI simulation disclaimer" data-disclaimer-version={DISCLAIMER.version} style={{ gap: 8 }}>
      {DISCLAIMER.full.map((p) => <p key={p}>{p}</p>)}
    </footer>
  );
}

/** A small "simulated" label next to personas or sales figures. */
export function SimulatedLabel({ kind }: { kind: "persona" | "sales" }) {
  return <Tag tone="ghost">{kind === "persona" ? DISCLAIMER.personaLabel : DISCLAIMER.salesLabel}</Tag>;
}

/** The caveat shown with desired-outcome results. */
export function OutcomeCaveat() {
  return <p className="small" role="note">{DISCLAIMER.outcomeCaveat}</p>;
}
