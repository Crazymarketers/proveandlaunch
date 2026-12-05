"use client";
/**
 * Keeps the active setup tab in view (client).
 */

import { useEffect } from "react";

/** Keeps the current screen's tab in view when the tab row scrolls sideways. */
export function ActiveTab() {
  useEffect(() => {
    const el = document.querySelector<HTMLElement>("nav[aria-label='Sales setup'] .tab.on");
    const row = el?.parentElement;
    if (el && row && row.scrollWidth > row.clientWidth) row.scrollLeft += el.getBoundingClientRect().left - row.getBoundingClientRect().left - (row.clientWidth - el.offsetWidth) / 2;
  }, []);
  return null;
}
