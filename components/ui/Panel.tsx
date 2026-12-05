/**
 * Design panels: `Panel` with an optional header, and `KV` label/value rows.
 */

import type { ReactNode } from "react";
/** Design `.panel` with an optional `.panel-h` header. Wrap content in `pad` for padding. */
export function Panel({ title, actions, children, pad, className, as: As = "section", labelledBy }: {
  title?: ReactNode; actions?: ReactNode; children: ReactNode; pad?: boolean; className?: string; as?: "section" | "div"; labelledBy?: string;
}) {
  return (
    <As className={["panel", className].filter(Boolean).join(" ")} aria-labelledby={labelledBy}>
      {(title || actions) && (
        <div className="panel-h">
          {typeof title === "string" ? <h2 className="h2" id={labelledBy}>{title}</h2> : title}
          {actions}
        </div>
      )}
      {pad ? <div className="pad">{children}</div> : children}
    </As>
  );
}
/** Page header: eyebrow, Anton headline, lede, and the right-hand actions. */
export function PageHeader({ eyebrow, title, lede, actions }: { eyebrow?: ReactNode; title: string; lede?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="ph">
      <div className="ph-l">
        {eyebrow && <span className="eyebrow">{eyebrow}</span>}
        <h1 className="display d-m">{title}</h1>
        {lede && <p className="lede">{lede}</p>}
      </div>
      {actions && <div className="ph-r">{actions}</div>}
    </div>
  );
}
/** A label and value row inside a panel. */
export function KV({ label, value }: { label: ReactNode; value: ReactNode }) {
  return <div className="kv"><span>{label}</span><b>{value}</b></div>;
}
