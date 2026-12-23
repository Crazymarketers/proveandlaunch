/**
 * Links that disappear when the part they lead to is switched off (client). The menu already leaves such entries out;
 * this does the same for the buttons and cards inside pages, so nobody is offered a page that would refuse them.
 *
 * It is only tidiness: each page and action still checks the switch on the server (platform/identity/parts.ts). The
 * layouts put the signed-in person's list in `PartsProvider`; without one (the console, tests) every link shows.
 */
"use client";
import Link from "next/link";
import { createContext, useContext, type ComponentProps, type ReactNode } from "react";
import { partLinkAllowed } from "@/platform/identity/parts";

const Off = createContext<readonly string[]>([]);

/** Tells every PartLink below it what is switched off for the signed-in person. */
export function PartsProvider({ off, children }: { off: readonly string[] | null | undefined; children: ReactNode }) {
  return <Off.Provider value={off ?? []}>{children}</Off.Provider>;
}

/** next/link, or nothing when the page it leads to is switched off for this person. */
export function PartLink(props: ComponentProps<typeof Link>) {
  const off = useContext(Off);
  const href = typeof props.href === "string" ? props.href : props.href.pathname ?? "";
  return partLinkAllowed(off, href) ? <Link {...props} /> : null;
}
