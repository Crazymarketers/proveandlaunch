/**
 * Design buttons: `Button` and `ButtonLink` with the lime, ghost, quiet, danger and default variants.
 */

import Link from "next/link";
import type { ComponentProps, ReactNode } from "react";

type Variant = "lime" | "ghost" | "quiet" | "danger" | "default";
type Common = { variant?: Variant; size?: "sm"; wide?: boolean; className?: string; children: ReactNode };

function cls({ variant = "default", size, wide, className }: Omit<Common, "children">) {
  return ["btn", variant !== "default" && variant, size, wide && "wide", className].filter(Boolean).join(" ");
}

/** Design `.btn`. One lime primary per screen. Labels start with a verb. */
export function Button({ variant, size, wide, className, children, ...rest }: Common & Omit<ComponentProps<"button">, "className">) {
  return <button type="button" className={cls({ variant, size, wide, className })} {...rest}>{children}</button>;
}

/** A link styled as a button. */
export function ButtonLink({ variant, size, wide, className, children, ...rest }: Common & Omit<ComponentProps<typeof Link>, "className">) {
  return <Link className={cls({ variant, size, wide, className })} {...rest}>{children}</Link>;
}
